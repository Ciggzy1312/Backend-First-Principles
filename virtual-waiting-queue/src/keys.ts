export function roomKeys(room: string) {
  const k = (name: string) => `vwr:{${room}}:${name}`;
  return {
    seq: k('seq'),       // counter that hands out ticket numbers
    queue: k('queue'),   // sorted set: waiting visitors, score = ticket number
    active: k('active'), // sorted set: visitors inside, score = pass expiry time
    seen: k('seen'),     // sorted set: waiting visitors, score = time of their last poll
  };
}