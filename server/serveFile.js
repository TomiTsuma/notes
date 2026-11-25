import path from 'path';

/**
 * Send a stored upload (a PDF, a text file, ...) to the client.
 *
 * Uses res.sendFile rather than `fs.createReadStream(file).pipe(res)`, which is what this used to do:
 *  - Content-Length, ETag and Last-Modified are set, and `Range` requests are answered with 206. pdf.js and
 *    Safari use ranges to read large PDFs in chunks instead of in one piece;
 *  - a read error (file removed or unreadable) becomes a 500 response. With a bare pipe the stream's 'error'
 *    event has no listener, which in Node is an uncaught exception and takes the whole server down.
 *
 * `file` is { path, mimeType } as returned by getFileContent() in bootstrap.js.
 */
export function sendStoredFile(res, file) {
  res.setHeader('Content-Type', file.mimeType);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(
    path.resolve(file.path),
    {
      acceptRanges: true,
      cacheControl: false, // keep the Cache-Control set above
      dotfiles: 'allow', // the data directory may live under a dot-directory
    },
    (err) => {
      if (!err) return;
      console.error('Send file error:', err.message);
      if (!res.headersSent) {
        res.status(err.status || 500).json({ error: 'Failed to read file' });
      } else {
        res.destroy(); // the response already started: all we can do is cut the connection
      }
    }
  );
}
