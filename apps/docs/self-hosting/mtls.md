# Mutual TLS

Use mutual TLS (mTLS) to require an enrolled device to present a client certificate before it can reach your self-hosted SilentSuite server. Set this up on the TLS reverse proxy. Each device still signs in with its SilentSuite account.

## Reverse proxy

Issue a client certificate and private key per device. Give the reverse proxy the CA certificate that issued the client certificates. Keep using a server certificate that clients trust for your hostname.

For Caddy, add `tls` to your existing site block. Mount the CA certificate where Caddy can read it. Keep the sync server reachable only through the proxy.

```text
sync.example.com {
    tls {
        client_auth {
            mode require_and_verify
            trust_pool file /etc/caddy/client-ca.pem
        }
    }
    reverse_proxy 127.0.0.1:3735
}
```

Verify that the endpoint rejects a connection without a client certificate and responds with a valid one.

```sh
curl https://sync.example.com/api/v1/authentication/is_etebase/
curl --cert device-chain.pem --key device-key.pem \
    https://sync.example.com/api/v1/authentication/is_etebase/
```

## Android

1. Import the device identity, including its private key, as a PKCS#12 client certificate in Android's credential settings.
2. In SilentSuite, open **Sign in**, expand **Advanced**, and enter the HTTPS server URL.
3. Tap **Choose client certificate** and select the identity in Android's certificate picker. Then sign in normally.

SilentSuite remembers the selected KeyChain identity for that HTTPS hostname and port and uses it for background sync. Return to the same sign-in screen and enter that URL to replace or remove the selection. When the server uses a private CA, make sure SilentSuite trusts the server certificate.

The optional in-app web calendar is available for hosted accounts. For web access to a self-hosted account, use the browser setup below.

## Desktop Bridge

Start the Bridge with these environment variables. Use the same server URL when adding or signing in to the account. Existing accounts for that URL use the identity after you restart the Bridge.

```sh
export SILENTSUITE_BRIDGE_MTLS_SERVER_URL=https://sync.example.com
export SILENTSUITE_BRIDGE_MTLS_CERT=/path/to/device-chain.pem
export SILENTSUITE_BRIDGE_MTLS_KEY=/path/to/device-key.pem
export NO_PROXY="${NO_PROXY:+$NO_PROXY,}127.0.0.1"
silentsuite-bridge
```

Set the equivalent environment variables for the Bridge process on Windows or in a service manager. Use a PEM certificate chain and an unencrypted PEM private key readable only by the account that runs the Bridge. Set `SSL_CERT_FILE` to a PEM CA bundle if needed to verify the upstream server certificate.

The Bridge's Etebase SDK connects through a private listener on loopback, and the Bridge presents the client identity on its upstream HTTPS connection. Keep `127.0.0.1` in `NO_PROXY`. If your environment also sets lowercase `no_proxy`, add it there too. These settings apply to one sync server URL per Bridge process. Your local CalDAV/CardDAV client continues to use its Bridge credentials. If you enable mTLS for a previously configured Bridge account, sign in again using the enrolled server URL. Bridge keeps that session tied to the server it authenticated to; changing the server URL is not a way to move an existing session.

## Web app

Serve the web app and the sync API on the **same HTTPS origin**. The browser uses its installed client identity for both page loads and sync requests. The hosted app at `app.silentsuite.io` accesses self-hosted servers cross-origin, where browser rules for client certificates on preflight requests vary.

Build and run the web app from the same release as your sync server. An empty server URL tells the self-hosted build to use the browser's current origin.

```sh
docker build -f Dockerfile.web \
    --build-arg NEXT_PUBLIC_SELF_HOSTED=true \
    --build-arg NEXT_PUBLIC_ETEBASE_SERVER_URL= \
    -t silentsuite-web .
docker run -d --name silentsuite-web -p 127.0.0.1:3000:3000 silentsuite-web
```

In the Caddy site above, replace the single `reverse_proxy` line with these handlers. Keep the same TLS client authentication settings.

```text
handle /api/v1/* {
    reverse_proxy 127.0.0.1:3735
}
handle {
    reverse_proxy 127.0.0.1:3000
}
```

Install the client identity in the browser or operating system certificate store, then open `https://sync.example.com` and select that identity if prompted.

### iPhone and iPad

Install the device's PKCS#12 client identity (`.p12` or `.pfx`) through a configuration profile or device management. Open your self-hosted URL in Safari and select the identity if prompted. Safari can access identities installed this way. [Apple's certificate deployment guide](https://support.apple.com/guide/deployment/distribute-certificates-depcdc9a6a3f/web) · [Apple's Safari client identity guidance](https://developer.apple.com/forums/thread/757401)

This gives you browser access to SilentSuite. Native iOS Calendar, Contacts, and Reminders sync is [outside the current iOS support](../user-guide/apps/ios.md). Client certificate selection in the Home Screen web app has not been verified.
