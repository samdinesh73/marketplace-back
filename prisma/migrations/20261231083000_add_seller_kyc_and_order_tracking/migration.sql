-- AlterTable
ALTER TABLE `order_items` ADD COLUMN `courierName` VARCHAR(100) NULL,
    ADD COLUMN `deliveredAt` DATETIME(3) NULL,
    ADD COLUMN `estimatedDelivery` DATETIME(3) NULL,
    ADD COLUMN `shippedAt` DATETIME(3) NULL,
    ADD COLUMN `trackingNumber` VARCHAR(100) NULL,
    ADD COLUMN `trackingUrl` VARCHAR(500) NULL;

-- AlterTable
ALTER TABLE `sellers` ADD COLUMN `accountHolderName` VARCHAR(120) NULL,
    ADD COLUMN `bankAccountNumber` VARCHAR(40) NULL,
    ADD COLUMN `bankIfscCode` VARCHAR(20) NULL,
    ADD COLUMN `bankName` VARCHAR(120) NULL,
    ADD COLUMN `gstNumber` VARCHAR(25) NULL,
    ADD COLUMN `kycDocumentUrl` VARCHAR(500) NULL,
    ADD COLUMN `kycNotes` TEXT NULL,
    ADD COLUMN `kycStatus` VARCHAR(30) NOT NULL DEFAULT 'PENDING',
    ADD COLUMN `panNumber` VARCHAR(20) NULL,
    ADD COLUMN `upiId` VARCHAR(100) NULL;
