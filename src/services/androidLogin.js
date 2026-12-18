import { createHash, randomBytes } from 'node:crypto';

const proof = /^[A-Za-z0-9_-]{43}$/;
const lifetime = 120_000;

// The browser receives only a one-use code. The app alone holds the verifier.
// Each server instance owns its short-lived grants. Restarting cancels them.
export function createAndroidLogin(now = Date.now) {
  const grants = new Map();
  const purge = () => {
    for (const [code, item] of grants) if (item.until <= now()) grants.delete(code);
  };
  return {
    issue(email, challenge) {
      if (typeof challenge !== 'string' || !proof.test(challenge)) return null;
      purge();
      if (grants.size >= 512) return null;
      const code = randomBytes(32).toString('base64url');
      grants.set(code, { email, challenge, until: now() + lifetime });
      return code;
    },
    consume({ code, verifier } = {}) {
      purge();
      const grant = grants.get(code);
      if (!grant || typeof verifier !== 'string' || !proof.test(verifier)) return null;
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      if (challenge !== grant.challenge) return null;
      grants.delete(code);
      return grant.email;
    },
  };
}

// Some tokeninfo responses omit the nonce. Read it from the exact ID token
// only after Google has verified that token and the audience and email match.
export function verifiedGoogleNonce(credential, email, clientId) {
  try {
    const [header, payload, signature, extra] = credential.split('.');
    if (!header || !payload || !signature || extra !== undefined) return null;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (claims.aud !== clientId || claims.email?.trim().toLowerCase() !== email) return null;
    return claims.nonce;
  } catch { return null; }
}
