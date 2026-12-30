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
Visit `/auth/logout` to sign out. Logout closes browser sockets and discards any
refresh token. Paired devices have a separate revocation lifecycle.

## Session length

Use the existing Settings → Infrastructure → Gateway → Auth → Native Browser Login fields
(or `gateway.auth.browserLogin` in config). Set `sessionMaxAgeSeconds` and
`requestOfflineAccess` there; the corresponding private-file settings are used when
these fields are unset. Saving these settings requires a Gateway restart; current
sessions end on restart. Issuer, credentials, and account mappings remain in the
private login file. Neither setting changes unless explicitly configured.

| Key                         | Type             | Default | Effect                                                                              |
| --------------------------- | ---------------- | ------- | ----------------------------------------------------------------------------------- |
| `sessionMaxAgeSeconds`      | positive integer | `900`   | Absolute maximum age of a browser session, counted from sign-in.                    |
| `oidc.requestOfflineAccess` | boolean          | `false` | Adds the standard `offline_access` scope so the provider can issue a refresh token. |

Without these keys a session lasts at most 15 minutes. LDAP sessions last
`sessionMaxAgeSeconds`. An OIDC session lasts until the ID token expires or
`sessionMaxAgeSeconds`, whichever is sooner.

With `requestOfflineAccess`, if the provider returns a refresh token, the gateway
refreshes shortly before expiry, even if a browser temporarily disconnects. A successful
refresh extends the session, never beyond `sessionMaxAgeSeconds` from sign-in.
A returned ID token must have the same issuer and subject. A refresh without an
ID token needs a positive `expires_in`. Any failure closes the session's sockets.
Refresh tokens are kept in gateway memory only, replaced when the provider rotates
them, and lost on restart or logout.

Limitations: the provider must allow `offline_access` for the client. Without a
refresh token or with the setting off, the session ends at ID token expiry.
Logout does not call the provider's revocation endpoint. Sessions do not survive
a gateway restart.

## Phones

From the authenticated WebUI choose **Pair a device** and select the access level.
Scan the QR code using the OpenClaw app on iOS or Android. Each device needs a new
code. The existing gateway setup-code and device approval rules still apply.
By default mobile pairing uses the login origin over WSS. An explicitly configured
pairing URL or remote gateway remains separate. Phones must trust the TLS chain
and reach the WebSocket endpoint without an interactive proxy login. Confirm
the expected device, reconnect and check its permissions before retiring the old route.
