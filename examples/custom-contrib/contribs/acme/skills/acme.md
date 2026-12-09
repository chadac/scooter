---
name: acme
type: knowledge
version: 1.0.0
triggers:
- acme
---

# Acme

Call the Acme API at `https://api.acme.example` with `curl`, or as `agent-broker acme/<path>`.
The broker adds the token: don't set or ask for one. It is read-only: anything but
GET comes back 403 with `X-Scooter-Policy`. Tell the user what to run instead.
