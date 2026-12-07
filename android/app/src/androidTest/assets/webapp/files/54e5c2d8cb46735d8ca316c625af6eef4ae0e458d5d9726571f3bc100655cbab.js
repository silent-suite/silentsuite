importScripts('./note-probe-dependency.js');
      const connectOrigin = "https://api.silentsuite.io";
      const violation = new Promise(resolve => {
        self.addEventListener('securitypolicyviolation', event => {
          if (event.effectiveDirective === 'connect-src' && event.blockedURI.startsWith(connectOrigin)) resolve(true);
        });
      });
      const refused = fetch(connectOrigin + '/.well-known/worker-csp-fixture', { credentials: 'omit' })
        .then(() => false, () => true);
      Promise.all([violation, refused]).then(([blockedByCsp, fetchRefused]) => {
        self.postMessage({ chunk: self.fixtureChunk, blockedByCsp, fetchRefused });
      });
