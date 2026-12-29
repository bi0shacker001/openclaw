# Browser login and mobile pairing

This fork supports an opt-in gateway login for a root-mounted Control UI behind a trusted HTTPS reverse proxy. OpenClaw performs OIDC authorization-code exchange and optional LDAPS binds. The proxy handles TLS and WebSocket forwarding. Keep a separate administrative recovery route while migrating.

## Configuration

Register the gateway's public HTTPS origin plus `/auth/callback` as the OIDC redirect URI. Configure a confidential client with the openid scope. Use the subject from that issuer for each operator.

Set `OPENCLAW_BROWSER_LOGIN_FILE` in the gateway service environment to a private file readable only by the gateway account (mode 0600). Example contents with placeholders follow. Omit either login method if unused.

```json
{
  "origin": "https://gateway.example.org",
  "oidc": {
    "issuer": "https://id.example.org/application/o/openclaw/",
    "clientId": "client-id",
    "clientSecret": "replace-locally",
    "subjects": { "provider-subject": "alice" }
  },
  "ldap": {
    "url": "ldaps://directory.example.org",
    "accounts": { "alice": { "dn": "uid=alice,ou=people,dc=example,dc=org", "user": "alice" } }
  }
}
```

Keep existing operator roles. In gateway settings select trusted-proxy mode, set
`gateway.auth.trustedProxy.userHeader` to `x-openclaw-native-session`, and
include the mapped names in `gateway.auth.trustedProxy.allowUsers`. This reserved
selector rejects an actual header of that name. Do not combine it with required
identity headers or Cloudflare JWT login. Only trust the exact ingress proxy addresses.
Set allowLoopback only for a trusted local proxy. Preserve the public Host,
overwrite forwarded protocol and client IP at the trusted edge, strip the selector
header, and forward the root and WebSocket routes without an external sign-in
redirect. Set the allowed Control UI origin to the exact HTTPS origin.
Keep secrets, cookies and callback query strings out of logs.

Restart the gateway after changing the private file. Browse to `/auth/login`.
Sessions last at most 15 minutes. Visit `/auth/logout` to sign out. Logout
closes browser sockets. Paired devices have a separate revocation lifecycle.

## Phones

From the authenticated WebUI choose **Pair a device** and select the access level.
Scan the QR code using the OpenClaw app on iOS or Android. Each device needs a new
code. The existing gateway setup-code and device approval rules still apply.
By default mobile pairing uses the login origin over WSS. An explicitly configured
pairing URL or remote gateway remains separate. Phones must trust the TLS chain
and reach the WebSocket endpoint without an interactive proxy login. Confirm
the expected device, reconnect and check its permissions before retiring the old route.
