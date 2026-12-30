-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "Style" AS ENUM ('SUPPORT', 'TESTING', 'ALPHA');

-- CreateEnum
CREATE TYPE "Status" AS ENUM ('NEW', 'TESTING', 'NEEDS_INFO', 'ANSWERED', 'WITH_DEVS', 'ON_NOTION', 'AWAITING_DEPLOY', 'FIXED', 'REMOVED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "Frequency" AS ENUM ('ALWAYS', 'SOMETIMES', 'ONCE', 'UNSURE');

-- CreateEnum
CREATE TYPE "RemoveReason" AS ENUM ('DUPLICATE', 'NOT_A_BUG', 'CANT_REPRODUCE', 'NOT_ENOUGH_DETAIL', 'SPAM');

-- CreateEnum
CREATE TYPE "FileKind" AS ENUM ('MEDIA', 'DOCUMENT', 'SKIPPED');

-- CreateTable
CREATE TABLE "Guild" (
    "id" TEXT NOT NULL,
    "style" "Style" NOT NULL DEFAULT 'SUPPORT',
    "buttonChannelID" TEXT,
    "reportsChannelID" TEXT,
    "logsChannelID" TEXT,
    "stickyChannelID" TEXT,
    "stickyMessageID" TEXT,
    "staffRoleIDs" TEXT[],
    "staffUserIDs" TEXT[],
    "nextNumber" INTEGER NOT NULL DEFAULT 1,
    "lastResetAt" TIMESTAMP(3),

    CONSTRAINT "Guild_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Report" (
    "id" SERIAL NOT NULL,
    "guildID" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "userID" TEXT NOT NULL,
    "username" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "description" TEXT NOT NULL,
    "steps" TEXT NOT NULL,
    "frequency" "Frequency",
    "status" "Status" NOT NULL DEFAULT 'NEW',
    "staffID" TEXT,
    "removeReason" "RemoveReason",
    "removeNote" TEXT,
    "rewarded" BOOLEAN NOT NULL DEFAULT false,
    "closedAt" TIMESTAMP(3),
    "channelID" TEXT,
    "messageID" TEXT,

    CONSTRAINT "Report_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "File" (
    "id" SERIAL NOT NULL,
    "reportID" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "FileKind" NOT NULL,

    CONSTRAINT "File_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Question" (
    "id" SERIAL NOT NULL,
    "reportID" INTEGER NOT NULL,
    "staffID" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT,
    "askedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),

    CONSTRAINT "Question_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Report_status_messageID_idx" ON "Report"("status", "messageID");

-- CreateIndex
CREATE UNIQUE INDEX "Report_guildID_number_key" ON "Report"("guildID", "number");

-- CreateIndex
CREATE INDEX "File_reportID_idx" ON "File"("reportID");

-- CreateIndex
CREATE INDEX "Question_reportID_idx" ON "Question"("reportID");

-- AddForeignKey
ALTER TABLE "Report" ADD CONSTRAINT "Report_guildID_fkey" FOREIGN KEY ("guildID") REFERENCES "Guild"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "File" ADD CONSTRAINT "File_reportID_fkey" FOREIGN KEY ("reportID") REFERENCES "Report"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Question" ADD CONSTRAINT "Question_reportID_fkey" FOREIGN KEY ("reportID") REFERENCES "Report"("id") ON DELETE CASCADE ON UPDATE CASCADE;
