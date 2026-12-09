// Petit serveur statique pour tester l'app en local, sans rien installer.
// Lancer depuis le dossier du projet : npm run serveur
// Puis l'app est servie sur http://localhost:3000/
import { createServer } from 'node:http';
import { appendFile, readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const port = Number(process.env.PORT) || 3000;
const projectFolder = resolve(fileURLToPath(new URL('..', import.meta.url)));

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.yaml': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

// Le panneau de la sonde envoie chaque ligne de son journal ici, pour qu'on
// puisse la lire sans copier-coller (fichier journal-sonde.log à la racine).
const journalFile = join(projectFolder, 'journal-sonde.log');

function receiveJournalLine(request, response) {
  let body = '';
  request.on('data', (chunk) => {
    body += chunk;
  });
  request.on('end', async () => {
    await appendFile(journalFile, body.replace(/\r?\n?$/, '\n'));
    response.writeHead(204, { 'Access-Control-Allow-Origin': '*' }).end();
  });
}

const server = createServer(async (request, response) => {
  if (request.method === 'POST' && request.url === '/journal') {
    receiveJournalLine(request, response);
    return;
  }
  const requestedPath = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  let filePath = normalize(join(projectFolder, requestedPath));

  // On ne sert que ce qui est dans le dossier du projet.
  if (filePath !== projectFolder && !filePath.startsWith(projectFolder + sep)) {
    response.writeHead(403).end('Interdit');
    return;
  }

  try {
    const fileInfo = await stat(filePath);
    if (fileInfo.isDirectory()) filePath = join(filePath, 'index.html');
    const fileContent = await readFile(filePath);
    response.writeHead(200, {
      'Content-Type': contentTypes[extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    response.end(fileContent);
    console.log(`200 ${requestedPath}`);
  } catch {
    response.writeHead(404).end('Introuvable');
    console.log(`404 ${requestedPath}`);
  }
});

server.listen(port, () => {
  console.log(`Serveur local prêt : http://localhost:${port}/`);
  console.log(`Sonde : http://localhost:${port}/sonde/index.html`);
});
