-- CreateEnum
CREATE TYPE "CareRequestStatus" AS ENUM ('OPEN', 'ACCEPTED', 'CANCELLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "CareOfferStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'WITHDRAWN');

-- CreateTable
CREATE TABLE "CareRequest" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "addressId" TEXT NOT NULL,
    "specialty" "Specialty" NOT NULL,
    "offeredRate" INTEGER NOT NULL,
    "notes" TEXT,
    "lat" DECIMAL(9,6) NOT NULL,
    "lng" DECIMAL(9,6) NOT NULL,
    "city" TEXT NOT NULL,
    "currentRadiusMeters" INTEGER NOT NULL DEFAULT 5000,
    "maxRadiusMeters" INTEGER NOT NULL DEFAULT 50000,
    "status" "CareRequestStatus" NOT NULL DEFAULT 'OPEN',
    "acceptedOfferId" TEXT,
    "bookingId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CareRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CareOffer" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "caregiverId" TEXT NOT NULL,
    "offeredRate" INTEGER NOT NULL,
    "etaMinutes" INTEGER NOT NULL,
    "distanceMeters" INTEGER NOT NULL,
    "note" TEXT,
    "status" "CareOfferStatus" NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CareOffer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CareRequest_bookingId_key" ON "CareRequest"("bookingId");

-- CreateIndex
CREATE INDEX "CareRequest_customerId_status_idx" ON "CareRequest"("customerId", "status");

-- CreateIndex
CREATE INDEX "CareRequest_status_expiresAt_idx" ON "CareRequest"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "CareRequest_city_status_idx" ON "CareRequest"("city", "status");

-- CreateIndex
CREATE INDEX "CareOffer_requestId_status_idx" ON "CareOffer"("requestId", "status");

-- CreateIndex
CREATE INDEX "CareOffer_caregiverId_status_idx" ON "CareOffer"("caregiverId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "CareOffer_requestId_caregiverId_key" ON "CareOffer"("requestId", "caregiverId");

-- AddForeignKey
ALTER TABLE "CareRequest" ADD CONSTRAINT "CareRequest_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CareRequest" ADD CONSTRAINT "CareRequest_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "PatientProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CareRequest" ADD CONSTRAINT "CareRequest_addressId_fkey" FOREIGN KEY ("addressId") REFERENCES "Address"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CareRequest" ADD CONSTRAINT "CareRequest_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CareOffer" ADD CONSTRAINT "CareOffer_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "CareRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CareOffer" ADD CONSTRAINT "CareOffer_caregiverId_fkey" FOREIGN KEY ("caregiverId") REFERENCES "CaregiverProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
