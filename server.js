require('dotenv').config();
const { createApp } = require('./src/server/app');
const { initDb, closeDb, getDbMode } = require('./src/server/db');

const PORT = Number(process.env.PORT || 3000);

async function start() {
    await initDb();
    const app = createApp();
    const server = app.listen(PORT, () => {
        console.log(`\n🩺 TomPED Neonatologia rodando em http://localhost:${PORT}`);
        console.log(`🗄️  Banco ativo: ${getDbMode() === 'neon_postgres' ? 'PostgreSQL / Neon (DATABASE_URL)' : 'PostgreSQL local embutido (PGlite em ./data/tomped-pg)'}\n`);
    });

    const shutdown = async () => {
        console.log('\nEncerrando servidor TomPED...');
        server.close(async () => {
            await closeDb();
            process.exit(0);
        });
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

start().catch((err) => {
    console.error('Falha ao iniciar o TomPED:', err);
    process.exit(1);
});
