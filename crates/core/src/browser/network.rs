//! Per-tab network admission. A public page never gets a private-network
//! request merely because a different private site was approved.
use std::time::Duration;

use serde_json::{Value, json};
use url::Url;

use super::{Link, Tab};

pub fn site(raw: &str) -> Option<String> {
    let u = Url::parse(raw).ok()?;
    if !matches!(u.scheme(), "http" | "https") || u.host().is_none() {
        return None;
    }
    Some(u.origin().ascii_serialization())
}

/// True for private literals/names and public-looking names resolving to
/// private space. Unknown DNS fails closed instead of letting Chrome guess.
async fn private_destination(raw: &str) -> Result<bool, String> {
    let u = Url::parse(raw).map_err(|_| "invalid network address")?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err("not a web address".into());
    }
    if crate::tools::web::internal_url(&u) {
        return Ok(true);
    }
    if let Some(url::Host::Domain(host)) = u.host() {
        let addrs = tokio::time::timeout(
            Duration::from_secs(5),
            tokio::net::lookup_host((host, u.port_or_known_default().unwrap_or(443))),
        )
        .await
        .map_err(|_| "network address lookup timed out")?
        .map_err(|_| "network address lookup failed")?;
        let ips: Vec<_> = addrs.collect();
        if ips.is_empty() {
            return Err("network address lookup was empty".into());
        }
        return Ok(ips.iter().any(|a| crate::tools::web::is_internal(a.ip())));
    }
    Ok(false)
}

fn private_page_request(document: &str, main_frame: bool, referer: Option<&str>) -> bool {
    match referer {
        Some(r) => site(r).as_deref() == Some(document),
        None => main_frame,
    }
}

impl Tab {
    /// Set before restoring or driving an agent's page, including shared tiles.
    pub(crate) fn network_as_agent(&self, session: &str, call: &str) {
        self.st.lock().network_agent = Some((session.to_string(), call.to_string()));
    }

    pub(crate) fn inherit_network(&self, parent: &Tab) {
        let agent = parent.st.lock().network_agent.clone();
        self.st.lock().network_agent = agent;
    }

    pub(super) fn network_begin(&self, link: &Link, p: &Value) -> u64 {
        let mut st = self.st.lock();
        if p["resourceType"] == "Document" && p["frameId"] == link.target {
            st.network_navigation = st.network_navigation.wrapping_add(1);
            st.network_document_site = None;
            st.network_pending_site = None;
        }
        st.network_navigation
    }

    pub(super) fn network_commit(&self, frame: &Value, restored: bool) {
        let mut st = self.st.lock();
        // A failed navigation, a history restore or a document without a
        // network request must not inherit the last page's private origin.
        let committed = frame["url"].as_str().and_then(site);
        st.network_document_site = st.network_pending_site.take().filter(|site| {
            !restored && frame["unreachableUrl"].is_null() && Some(site) == committed.as_ref()
        });
        if restored || frame["unreachableUrl"].is_string() || committed.is_none() {
            st.network_navigation = st.network_navigation.wrapping_add(1);
        }
    }

    #[cfg(test)]
    async fn test_network_request(&self, link: &Link, p: Value) {
        let navigation = self.network_begin(link, &p);
        self.network_request(link, p, navigation).await;
    }

    async fn admit_private(&self, link: &Link, p: &Value, origin: &str, main: bool) -> bool {
        let (agent, document) = {
            let st = self.st.lock();
            (st.network_agent.clone(), st.network_document_site.clone())
        };
        if main {
            if agent.is_none() {
                return true; // The user opened this site, not every private site.
            }
        } else {
            // A public page cannot borrow a site's approval, even if its
            // own name now points to a private address.
            let Some(document) = document else {
                return false;
            };
            let main_frame = p["frameId"] == link.target;
            let referer = p["request"]["headers"]
                .as_object()
                .and_then(|h| h.iter().find(|(k, _)| k.eq_ignore_ascii_case("referer")))
                .and_then(|(_, v)| v.as_str());
            let own = document == origin && private_page_request(&document, main_frame, referer);
            if own && main_frame {
                return true;
            }
            let private_source = match referer {
                Some(r) => private_destination(r).await == Ok(true),
                None => main_frame,
            };
            if !private_source {
                return false;
            }
            if own {
                return true;
            }
        }
        let Some(host) = self.shared.upgrade().and_then(|s| s.host()) else {
            return false;
        };
        let caller = match agent {
            Some(actor) => Some(actor),
            None => {
                // Even without an active turn the owner may already have
                // named this exact site in settings.
                if host
                    .browser_config()
                    .private_sites
                    .iter()
                    .any(|s| site(s).as_deref() == Some(origin))
                {
                    return true;
                }
                self.chat()
                    .or_else(|| self.owner())
                    .map(|s| (s, String::new()))
            }
        };
        match caller {
            Some((session, call)) => host
                .approve_private_site(&session, &call, origin)
                .await
                .is_ok(),
            None => false,
        }
    }
    pub(super) async fn network_request(&self, link: &Link, p: Value, navigation: u64) {
        let raw = p["request"]["url"].as_str().unwrap_or_default();
        let target = site(raw);
        let host = self.shared.upgrade().and_then(|s| s.host());
        let own_port = host.as_ref().and_then(|h| h.own_port());
        let main = p["resourceType"] == "Document" && p["frameId"] == link.target;
        // The harness port remains denied at every address, also aliases.
        let mut allowed = Url::parse(raw).ok().is_some_and(|u| {
            matches!(u.scheme(), "http" | "https") && own_port != u.port_or_known_default()
        });
        let mut private_main = false;
        if allowed {
            allowed = match private_destination(raw).await {
                Ok(false) => true,
                Ok(true) => match target.as_deref() {
                    Some(origin) => {
                        private_main = main;
                        self.admit_private(link, &p, origin, main).await
                    }
                    None => false,
                },
                Err(_) => false,
            };
        }
        // A Stop, closed tab or browser restart while admission waited cannot
        // release a request on an old page. No locks span approval or DNS.
        allowed &= self
            .link()
            .is_ok_and(|now| now.session == link.session && now.generation == link.generation);
        let mut st = self.st.lock();
        allowed &= st.network_navigation == navigation;
        if allowed && private_main {
            st.network_pending_site = target;
        }
        link.cdp.send(
            Some(&link.session),
            if allowed {
                "Fetch.continueRequest"
            } else {
                "Fetch.failRequest"
            },
            if allowed {
                json!({"requestId":p["requestId"]})
            } else {
                json!({"requestId":p["requestId"],"errorReason":"BlockedByClient"})
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn private_network_destinations_are_not_public() {
        for url in [
            "http://127.0.0.1/",
            "http://10.0.0.1/",
            "http://172.16.0.1/",
            "http://192.168.0.1/",
            "http://100.64.0.1/",
            "http://169.254.169.254/",
            "http://[::1]/",
            "http://[fd00::1]/",
            "http://[fe80::1]/",
            "http://[::ffff:127.0.0.1]/",
            "http://printer.local/",
            "http://localhost./",
        ] {
            assert!(private_destination(url).await.unwrap(), "{url}");
        }
        assert!(!private_destination("https://8.8.8.8/").await.unwrap());
        assert!(private_destination("file:///etc/hosts").await.is_err());
    }

    #[tokio::test]
    async fn request_interception_denies_blind_requests_but_keeps_user_opened_sites() {
        use crate::browser::{BrowserConfig, cdp::Cdp, tests::fixture_browsers};
        let tmp = tempfile::tempdir().unwrap();
        let (_host, browsers) = fixture_browsers(tmp.path(), BrowserConfig::default());
        let tab = browsers.new_agent_tab("chat", "about:blank", None).unwrap();
        let (cdp, mut out, _) = Cdp::channel();
        let link = Link {
            cdp,
            target: "main".into(),
            session: "page".into(),
            generation: 1,
        };
        tab.st.lock().link = Some(link.clone());
        let req = |id, url: &str, kind: &str| json!({"requestId":id,"networkId":id,"request":{"url":url,"headers":{}},"frameId":"main","resourceType":kind});
        // Agent navigation cannot use a local site without the Host's admission.
        tab.network_as_agent("chat", "call");
        tab.test_network_request(&link, req("a", "http://127.0.0.1:18272/", "Document"))
            .await;
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(answer["method"], "Fetch.failRequest");
        // User typing a private origin is not turned into an agent approval.
        tab.input(tessera_proto::BrowserInputEvent::Text {
            text: "user takeover".into(),
        })
        .await
        .unwrap();
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(answer["method"], "Input.insertText");
        assert!(tab.st.lock().network_agent.is_none());
        tab.test_network_request(&link, req("b", "http://127.0.0.1:18272/", "Document"))
            .await;
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(answer["method"], "Fetch.continueRequest");
        tab.network_commit(&json!({"url":"http://127.0.0.1:18272/"}), false);
        tab.test_network_request(&link, req("c", "http://127.0.0.1:18272/image", "Image"))
            .await;
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(answer["method"], "Fetch.continueRequest");
        let mut iframe = req("child", "http://127.0.0.1:18272/blind", "Fetch");
        iframe["frameId"] = json!("public-subframe");
        tab.test_network_request(&link, iframe).await;
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(
            answer["method"], "Fetch.failRequest",
            "a public iframe cannot hide its origin with no-referrer"
        );
        // A private frame cannot use the top page's grant for a different port.
        let mut own_frame = req("own-frame", "http://127.0.0.1:18273/data", "Fetch");
        own_frame["frameId"] = json!("private-subframe");
        own_frame["request"]["headers"] = json!({"Referer": "http://127.0.0.1:18272/"});
        tab.test_network_request(&link, own_frame).await;
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(answer["method"], "Fetch.failRequest");
        let mut public_frame = req("public-frame", "http://127.0.0.1:18273/data", "Fetch");
        public_frame["frameId"] = json!("public-subframe");
        public_frame["request"]["headers"] = json!({"Referer": "https://8.8.8.8/ad"});
        tab.test_network_request(&link, public_frame).await;
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(answer["method"], "Fetch.failRequest");
        for url in [
            "about:blank",
            "data:text/plain,notes",
            "blob:http://127.0.0.1:18272/notes",
            "http://127.0.0.1:18272/history",
        ] {
            tab.network_commit(&json!({"url":url}), url.ends_with("history"));
            tab.test_network_request(&link, req("note", "http://127.0.0.1:18272/note", "Fetch"))
                .await;
            let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
            assert_eq!(
                answer["method"], "Fetch.failRequest",
                "{url} must not inherit the last site's approval"
            );
            tab.test_network_request(&link, req("back", "http://127.0.0.1:18272/", "Document"))
                .await;
            let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
            assert_eq!(answer["method"], "Fetch.continueRequest");
            tab.network_commit(&json!({"url":"http://127.0.0.1:18272/"}), false);
        }
        tab.test_network_request(&link, req("d", "https://8.8.8.8/", "Document"))
            .await;
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(answer["method"], "Fetch.continueRequest");
        tab.test_network_request(&link, req("e", "http://127.0.0.1:18272/blind", "Fetch"))
            .await;
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(answer["method"], "Fetch.failRequest");
        let old = req("old", "https://8.8.8.8/old", "Document");
        let old_navigation = tab.network_begin(&link, &old);
        let newer = req("newer", "https://8.8.8.8/new", "Document");
        let newer_navigation = tab.network_begin(&link, &newer);
        tab.network_request(&link, old, old_navigation).await;
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(
            answer["method"], "Fetch.failRequest",
            "superseded navigation cannot overwrite current admission"
        );
        tab.network_request(&link, newer, newer_navigation).await;
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(answer["method"], "Fetch.continueRequest");
        tab.st.lock().link = None;
        tab.test_network_request(&link, req("f", "https://8.8.8.8/", "Document"))
            .await;
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(
            answer["method"], "Fetch.failRequest",
            "stale tab cannot resume a request"
        );
    }

    #[test]
    fn a_public_page_cannot_borrow_a_private_sites_allowance() {
        let private = "http://127.0.0.1:18272";
        assert!(!private_page_request(private, false, None));
        assert!(!private_page_request(
            private,
            true,
            Some("https://example.com/page")
        ));
        assert!(private_page_request(
            private,
            false,
            Some("http://127.0.0.1:18272/page")
        ));
        assert!(private_page_request(private, true, None));
        assert_eq!(
            site("http://LOCALHOST:18272/a?b=1"),
            Some("http://localhost:18272".into())
        );
    }
}
