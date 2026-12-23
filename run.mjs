// Entry: LOCAL_ONLY runs the lightweight local-model node, otherwise the full core.
if (process.env.LOCAL_ONLY === '1') await import('./local-node.mjs');
else await import('./server.mjs');
