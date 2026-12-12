import { getConnection } from "@/modules/database/connection.js";
import { runMigrations } from "@/modules/database/migrations.js";
import { INIT_SCHEMA_SQL } from "@/modules/database/schema.js";

import { initializeIdempotencyReceiptsSchema } from './repositories/idempotency-receipts.db.js';
import { migrateRozDirectories } from './roz-storage-directories.js';
import { initializeRoz } from './repositories/roz.db.js';
import { initializeSessionDigests } from './repositories/session-digests.db.js';
import { initializeSchedulesSchema } from './repositories/schedules.db.js';
import { initializeSessionControlSchema } from './repositories/session-control.db.js';
import { initializeSessionExtensionsSchema } from './repositories/session-extensions.db.js';
import { initializeSessionMessagesSchema } from './repositories/session-messages.db.js';

// Initialize database with schema
export const initializeDatabase = async () => {
    try {
        const db = getConnection();
        db.exec(INIT_SCHEMA_SQL);
        console.log('Database schema applied');
        runMigrations(db);
        initializeSessionMessagesSchema(db);
        initializeSessionExtensionsSchema(db);
        initializeIdempotencyReceiptsSchema(db);
        initializeSessionControlSchema(db);
        initializeSchedulesSchema(db);
        initializeRoz(db);
        migrateRozDirectories(db);
        initializeSessionDigests(db);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log('Database initialization failed', { error: message });
        throw err;
    }
};
