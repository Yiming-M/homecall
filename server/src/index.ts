import { createApp } from './app.ts';
import { Auth } from './auth.ts';
import { config } from './config.ts';
import { detectTailscaleIPv4, detectZeroTierCidrs } from './ice.ts';
import { NativeAudio } from './native.ts';
import { Power } from './power.ts';
import { pushFromConfig, type PushSender } from './push.ts';
import { Ringer } from './ringer.ts';
import { TurnServer } from './turn.ts';

async function main() {
  const auth = new Auth(config.dataDir);
  const native = new NativeAudio(config.nativeHelper);
  const ringer = new Ringer(native, config.sounds);
  const power = new Power(config.nativeHelper, `HomeCall (port ${config.port}): keep this Mac awake for calls`);

  const turnHost = config.turn.enabled ? config.turn.host || (await detectTailscaleIPv4(config.tailscaleBinary)) : null;
  const turn = config.turn.enabled
    ? new TurnServer({ ...config.turn, host: turnHost, dataDir: config.dataDir })
    : null;

  const blockRaw = process.env.HOMECALL_ICE_BLOCK_CIDRS?.trim();
  const iceBlockCidrs = blockRaw === 'none' ? [] : config.iceBlockCidrs.length ? config.iceBlockCidrs : detectZeroTierCidrs();

  // A broken push configuration turns push off (logged, and shown by the admin status); calls work without it.
  let push: PushSender | null = null;
  let pushError: string | null = null;
  try {
    push = pushFromConfig(config);
  } catch (err) {
    pushError = (err as Error).message;
    console.error(`[push] disabled: ${pushError}`);
  }

  const app = createApp({ config, auth, native, ringer, power, turn, turnHost, iceBlockCidrs, push, pushError });

  native.startWatching();
  power.start();
  await native.refresh().catch((err) => console.error('[native] initial list failed:', err.message));
  turn?.start();

  await new Promise<void>((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(config.port, config.host, () => resolve());
  });

  const snap = native.snapshot;
  console.log(`[homecall] listening on http://${config.host}:${config.port}`);
  console.log(`[homecall] public URL: ${config.publicUrl || '(set HOMECALL_PUBLIC_URL)'}  receiver: ${config.receiverUrl}`);
  console.log(`[homecall] audio devices: ${snap?.audio.devices.map((d) => d.name).join(', ') ?? 'unavailable'}; cameras: ${snap?.cameras.length ?? 0}`);
  console.log(`[homecall] TURN: ${turnHost ? `${turnHost}:${config.turn.port}` : 'disabled'}; ICE blocked: ${iceBlockCidrs.join(', ') || 'none'}`);
  const pushOff = config.push.mode === 'relay' ? 'off (relay mode, no relay URL: HOMECALL_PUSH_RELAY_URL)' : 'off (no APNs key configured)';
  console.log(`[homecall] push: ${push ? push.description : pushError ? 'disabled (configuration error)' : pushOff}`);

  let closing = false;
  const stop = async (sig: string) => {
    if (closing) return;
    closing = true;
    console.log(`[homecall] ${sig} — shutting down`);
    const force = setTimeout(() => process.exit(1), 5000);
    try {
      await app.shutdown();
    } finally {
      native.stop();
      turn?.stop();
      await power.stop();
      clearTimeout(force);
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
}

main().catch((err) => {
  console.error('[homecall] fatal:', err);
  process.exit(1);
});
