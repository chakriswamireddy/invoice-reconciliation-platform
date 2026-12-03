// Minimal static file server used by the extraction benchmark.
// Serves a directory (default /tmp/e2e) on port 8099 so the n8n container can
// download generated fixtures via http://localhost:8099/<path>.
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(process.argv[2] || '/tmp/e2e');
const PORT = Number(process.argv[3] || 8099);
const TYPES = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.txt': 'text/plain; charset=utf-8',
};

http
  .createServer((req, res) => {
    const url = decodeURIComponent((req.url || '/').split('?')[0]);
    let file = path.join(ROOT, url === '/' ? '/index.html' : url);
    if (!file.startsWith(ROOT)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    fs.readFile(file, (err, buf) => {
      if (err) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': buf.length });
      res.end(buf);
    });
  })
  .listen(PORT, '::', () => console.log(`static server on :${PORT} serving ${ROOT}`));
