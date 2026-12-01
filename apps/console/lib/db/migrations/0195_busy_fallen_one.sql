ALTER TABLE "factura" ADD COLUMN "order_number" text;--> statement-breakpoint
ALTER TABLE "factura" ADD COLUMN "transaction_reference" text;--> statement-breakpoint
ALTER TABLE "factura" ADD COLUMN "payment_method" text;--> statement-breakpoint
ALTER TABLE "factura" ADD COLUMN "vies_evidence" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "factura_order_number_invoice" ON "factura" USING btree ("order_number") WHERE kind = 'invoice' AND order_number IS NOT NULL;--> statement-breakpoint
ALTER TABLE "factura" ADD CONSTRAINT "factura_eshop_columns_together" CHECK ((order_number IS NULL) = (transaction_reference IS NULL));--> statement-breakpoint
ALTER TABLE "factura" ADD CONSTRAINT "factura_eshop_stripe_only" CHECK (order_number IS NULL OR source = 'stripe');