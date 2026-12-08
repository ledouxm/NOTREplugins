import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { Duration, Effect } from 'effect'
import type { PrinterLink } from './fleet.ts'

/**
 * The plugin's one Node adapter (AGENTS.md: `@effect/platform-node` only in the module that builds the Node layers):
 * a Bambu printer's MQTT port is TLS on 8883 behind a certificate the printer signs itself, so this connection, to
 * the configured printer's address only, does not check it against a CA. The access code is the shared secret.
 */
export const bambuLink: PrinterLink = {
  mqtt: host =>
    NodeSocket.makeTls({ host, port: 8883, rejectUnauthorized: false, openTimeout: Duration.seconds(10) }).pipe(
      Effect.withSpan('printer socket open', { attributes: { port: 8883 } }),
    ),
}
