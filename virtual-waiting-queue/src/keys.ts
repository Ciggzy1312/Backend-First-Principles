export function roomKeys(room: string) {
  const k = (name: string) => `vwr:{${room}}:${name}`;
  return {
    seq: k('seq'),
    queue: k('queue'),
    active: k('active'),
  };
}