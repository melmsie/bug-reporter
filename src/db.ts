import { PrismaPg } from '@prisma/adapter-pg';
import { databaseUrl } from './env.ts';
import { PrismaClient } from './generated/prisma/client.ts';

export const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl() }) });
