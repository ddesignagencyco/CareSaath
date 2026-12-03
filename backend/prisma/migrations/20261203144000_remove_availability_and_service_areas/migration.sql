-- DropForeignKey
ALTER TABLE "CaregiverServiceArea" DROP CONSTRAINT IF EXISTS "CaregiverServiceArea_caregiverId_fkey";

-- DropForeignKey
ALTER TABLE "AvailabilityRule" DROP CONSTRAINT IF EXISTS "AvailabilityRule_caregiverId_fkey";

-- DropForeignKey
ALTER TABLE "AvailabilityBlock" DROP CONSTRAINT IF EXISTS "AvailabilityBlock_caregiverId_fkey";

-- DropTable
DROP TABLE IF EXISTS "CaregiverServiceArea";

-- DropTable
DROP TABLE IF EXISTS "AvailabilityRule";

-- DropTable
DROP TABLE IF EXISTS "AvailabilityBlock";
