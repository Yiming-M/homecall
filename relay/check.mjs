// Checks a deployed push relay without a real device (DEPLOY.md, step 6):
//
//   node check.mjs https://homecall-push.<your-subdomain>.workers.dev
//
// For each APNs environment it registers a made-up device token and pushes a call to it. APNs checks the provider
// token before the device token, so "BadDeviceToken" means: the Worker reached APNs over HTTP/2, and APNs accepted
// the relay's key, Key ID and Team ID for that environment. Nothing reaches a device. Prints no secrets.
const url = process.argv[2]?.replace(/\/+$/, '');
if (!url) {
  console.error('usage: node check.mjs https://homecall-push.<your-subdomain>.workers.dev');
  process.exit(2);
}

const post = async (path, body) => {
  const r = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

const HINTS = {
  InvalidProviderToken: 'APNs refused the key: check APNS_KEY_ID in wrangler.toml and the APNS_KEY_P8 secret',
  BadEnvironmentKeyInToken: 'the key is not for this environment (see DEPLOY.md, step 1)',
  TopicDisallowed: 'the key is not allowed to push to this app (see DEPLOY.md, step 1)',
  ExpiredProviderToken: "the Worker's clock or the token period is off",
};

const health = await fetch(`${url}/v1/health`).then((r) => r.json()).catch((e) => ({ error: e.message }));
console.log(health.ok ? `✅ health: ${health.app} ${health.version}` : `❌ health: ${JSON.stringify(health)}`);
let ok = Boolean(health.ok);

for (const environment of ['production', 'sandbox']) {
  const reg = await post('/v1/register', { token: '00'.repeat(32), environment });
  if (reg.status !== 200) {
    console.log(`❌ ${environment}: register answered ${reg.status} ${JSON.stringify(reg.body)}`);
    ok = false;
    continue;
  }
  const push = await post('/v1/push', {
    handle: reg.body.handle,
    push: { callId: 'relaycheck01', callerId: 'home', mode: 'audio', ringUntil: Date.now() + 45_000 },
  });
  const reason = push.body.reason;
  if (push.status === 410 && reason === 'BadDeviceToken') console.log(`✅ ${environment}: reached APNs over HTTP/2, and APNs accepted the key`);
  else {
    const hint = push.body.apnsStatus === 0 ? 'the Worker did not reach APNs' : HINTS[reason] ?? 'unexpected answer';
    // Sandbox serves only development builds (Xcode); production is what App Store users need.
    const mark = environment === 'sandbox' ? '⚠️ ' : '❌';
    console.log(`${mark} ${environment}: ${push.status} ${JSON.stringify(push.body)}: ${hint}`);
    if (environment === 'production') ok = false;
  }
}
process.exit(ok ? 0 : 1);
