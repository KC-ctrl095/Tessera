// RPC answers belong to the connection that sent them, not a later server
// (or a fresh connection to the same server).
import { backend } from './backend';
let generation = 0;
/** The connection that stands, by the number the shell gives each one. */
let standing: string | null = null;
backend.onStatus((s) => {
  const now = s.epoch ? `${s.serverId} ${s.epoch}` : null;
  // Said again (asked before the login was answered; pairing, then taking over what it connected): what was asked over it is still good.
  if (now && now === standing) return;
  standing = now;
  generation++;
});
export const connectionGeneration = () => generation;
