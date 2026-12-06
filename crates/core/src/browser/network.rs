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

fn same_private_document(document: Option<&str>, target: &str, referer: Option<&str>) -> bool {
    document == Some(target) && referer.is_none_or(|r| site(r).as_deref() == Some(target))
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
            st.network_document_private = false;
        }
        st.network_navigation
    }

    #[cfg(test)]
    async fn test_network_request(&self, link: &Link, p: Value) {
        let navigation = self.network_begin(link, &p);
        self.network_request(link, p, navigation).await;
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
                Ok(true) => {
                    let (agent, document, document_private) = {
                        let st = self.st.lock();
                        (
                            st.network_agent.clone(),
                            st.network_document_site.clone(),
                            st.network_document_private,
                        )
                    };
                    if main {
                        private_main = match (agent, host.as_ref(), target.as_deref()) {
                            (Some((session, call)), Some(host), Some(site)) => host
                                .approve_private_site(&session, &call, site)
                                .await
                                .is_ok(),
                            (None, _, Some(_)) => true, // user-opened web view
                            _ => false,
                        };
                        private_main
                    } else {
                        // No iframe, image, form, fetch or blind request from a
                        // public page may borrow another site's permission.
                        let referer = p["request"]["headers"]
                            .as_object()
                            .and_then(|h| h.iter().find(|(k, _)| k.eq_ignore_ascii_case("referer")))
                            .and_then(|(_, v)| v.as_str());
                        let own = p["frameId"] == link.target
                            && target.as_deref().is_some_and(|site| {
                                same_private_document(document.as_deref(), site, referer)
                            });
                        // A private page that was let in (opened by the user or
                        // approved) may load from other private sites, as home
                        // network apps do, through its own private frames only:
                        // a public frame inside it can't borrow that.
                        own || (document_private
                            && match referer {
                                Some(r) => private_destination(r).await == Ok(true),
                                None => p["frameId"] == link.target,
                            })
                    }
                }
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
        if allowed && main {
            st.network_document_site = target;
            st.network_document_private = private_main;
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
        let req = |id, url: &str, kind: &str| json!({"requestId":id,"request":{"url":url,"headers":{}},"frameId":"main","resourceType":kind});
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
        // The private page's own private frames may load from another
        // private site (home network apps do); a public frame in it may not.
        let mut own_frame = req("own-frame", "http://127.0.0.1:18273/data", "Fetch");
        own_frame["frameId"] = json!("private-subframe");
        own_frame["request"]["headers"] = json!({"Referer": "http://127.0.0.1:18272/"});
        tab.test_network_request(&link, own_frame).await;
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(answer["method"], "Fetch.continueRequest");
        let mut public_frame = req("public-frame", "http://127.0.0.1:18273/data", "Fetch");
        public_frame["frameId"] = json!("public-subframe");
        public_frame["request"]["headers"] = json!({"Referer": "https://8.8.8.8/ad"});
        tab.test_network_request(&link, public_frame).await;
        let answer: Value = serde_json::from_slice(&out.recv().await.unwrap()).unwrap();
        assert_eq!(answer["method"], "Fetch.failRequest");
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
        assert!(!same_private_document(
            Some("https://example.com"),
            private,
            None
        ));
        assert!(!same_private_document(
            Some(private),
            private,
            Some("https://example.com/page")
        ));
        assert!(same_private_document(
            Some(private),
            private,
            Some("http://127.0.0.1:18272/page")
        ));
        assert!(!same_private_document(
            Some(private),
            "http://127.0.0.1:18273",
            None
        ));
        assert_eq!(
            site("http://LOCALHOST:18272/a?b=1"),
            Some("http://localhost:18272".into())
        );
    }
}
