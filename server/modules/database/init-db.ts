import { getConnection } from "@/modules/database/connection.js";
import { runMigrations } from "@/modules/database/migrations.js";
import { INIT_SCHEMA_SQL } from "@/modules/database/schema.js";

import { initializeAcpChatSchema } from './repositories/acp-chat.db.js';
import { initializePersonalAgent } from './repositories/personal-agent.db.js';
import { initializeSchedulesSchema } from './repositories/schedules.db.js';
import { SESSION_CONTROL_SCHEMA } from './repositories/session-control.db.js';
import { initializeSessionExtensionsSchema } from './repositories/session-extensions.db.js';

// Initialize database with schema
export const initializeDatabase = async () => {
    try {
        const db = getConnection();
        db.exec(INIT_SCHEMA_SQL);
        console.log('Database schema applied');
        runMigrations(db);
        initializeAcpChatSchema(db);
        initializeSessionExtensionsSchema(db);
        db.exec(SESSION_CONTROL_SCHEMA);
        initializeSchedulesSchema(db);
        initializePersonalAgent(db);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log('Database initialization failed', { error: message });
        throw err;
    }
};
