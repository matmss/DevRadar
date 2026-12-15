// Preloaded (`node -r`) into a backend process of startup-retry.feature: points its DNS resolver at
// the fake DNS server named in DEVRADAR_TEST_DNS (127.0.0.1:<port>, support/fake-dns.js), as an
// /etc/resolv.conf naming a resolver that misbehaves would. The SRV and TXT lookups of a
// mongodb+srv:// URI (the driver's, through node:dns) then get that server's answer.
require('dns').setServers([process.env.DEVRADAR_TEST_DNS]);
