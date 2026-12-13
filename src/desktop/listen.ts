import {once} from 'node:events';
import type {Server} from 'node:http';

// Fetch blocks these ports even on loopback. Windows can allocate dynamic ports starting at 1024.
const blocked = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
  6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

export async function listenWeb(server: Server, host: string, port = 0) {
  for (let attempt = 0; attempt < 16; attempt++) {
    server.listen(port, host);
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('未取得服务地址');
    if (port || !blocked.has(address.port)) return address;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
  throw new Error('未取得浏览器允许访问的本地端口');
}
