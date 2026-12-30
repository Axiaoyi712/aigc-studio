// Keep setup, studio and integration tests on browser-accessible loopback ports.
export async function listenLocal(server, first = 20000 + Math.floor(Math.random() * 39950)) {
  for (let port = first; port < first + 30 && port <= 65535; port++) {
    try {
      await new Promise((ok, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); ok(); });
      });
      return 'http://127.0.0.1:' + server.address().port;
    } catch (err) {
      if (!['EADDRINUSE', 'EACCES'].includes(err.code)) throw err;
    }
  }
  throw Error('没有找到可用的本地端口，请检查配置或关闭重复的工作台。');
}
