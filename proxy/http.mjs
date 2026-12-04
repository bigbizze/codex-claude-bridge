export class RequestError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
export function json(res, status, body) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }
