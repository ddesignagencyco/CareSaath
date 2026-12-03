-- AlterTable
ALTER TABLE "CareRequest"
    ADD COLUMN "isUrgent" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "bookingType" "BookingType" NOT NULL DEFAULT 'SINGLE',
    ADD COLUMN "startDate" DATE,
    ADD COLUMN "endDate" DATE,
    ADD COLUMN "timeWindowStart" TEXT,
    ADD COLUMN "timeWindowEnd" TEXT,
    ADD COLUMN "recurrenceDays" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
