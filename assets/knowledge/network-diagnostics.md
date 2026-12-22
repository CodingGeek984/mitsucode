# Network & DNS Diagnostics

## DNS Hygiene
- Verify `SPF` (`v=spf1 ... -all`), `DMARC` (`_dmarc.<domain>` with `p=quarantine` or `p=reject`), and `DKIM` selectors to reduce spoofing risk.
- Publish `CAA` records restricting certificate issuance to authorized Certificate Authorities.

## TLS & Transport Verification
- Confirm TLS 1.2+ / TLS 1.3 negotiation and disable TLS 1.0/1.1.
- Monitor certificate expiration (`>= 14` days remaining) and verify SAN coverage matches production hostnames.

## Service Exposure Review
- Audit open ports and banners against expected ingress topology.
- Restrict administrative and datastore ports (SSH, Redis, MongoDB, Elasticsearch, Docker API) to private interfaces or VPNs.
