# Reaching Tessera from anywhere

At home your phone reaches Tessera over your Wi-Fi, once **Allow other devices on the network** is on. Away from home it can't, until you give Tessera an address on the internet. It stays private: only devices you added get in, and what the apps send is locked on the way.

## The easy way: Cloudflare

You need a free Cloudflare account with **Zero Trust** turned on, and your own web address there (a domain, about $10 a year).

Open **Settings → Connection**, press **Set up remote access**, pick **Set it up with Cloudflare** and follow the steps on screen. Your paired phones learn the new address by themselves once they have opened Tessera at home.

## Without buying an address: Tailscale

Put the free Tailscale app on the Tessera computer and on your phone, signed in to the same account. Turn on **Allow other devices on the network**, then pick **I use Tailscale or my own tunnel** in the same place and follow along.

## Switch it off

**Settings → Connection** shows the address and lets you remove it.
