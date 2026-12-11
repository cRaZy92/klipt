CREATE TABLE "drop_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"user_id" uuid NOT NULL,
	"note" text,
	"kind" text NOT NULL,
	"max_clips" integer NOT NULL,
	"clips_received" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"disabled_at" timestamp with time zone,
	CONSTRAINT "drop_links_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "drop_uploads" (
	"upload_id" text PRIMARY KEY NOT NULL,
	"drop_link_id" uuid NOT NULL,
	"sender_hash" text NOT NULL,
	"state" text DEFAULT 'uploading' NOT NULL,
	"clip_id" text,
	"title" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "clips" ADD COLUMN "visitor" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "clips" ADD COLUMN "drop_link_id" uuid;--> statement-breakpoint
ALTER TABLE "drop_links" ADD CONSTRAINT "drop_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drop_uploads" ADD CONSTRAINT "drop_uploads_drop_link_id_drop_links_id_fk" FOREIGN KEY ("drop_link_id") REFERENCES "public"."drop_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "drop_links_user_idx" ON "drop_links" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "drop_uploads_link_idx" ON "drop_uploads" USING btree ("drop_link_id");--> statement-breakpoint
ALTER TABLE "clips" ADD CONSTRAINT "clips_drop_link_id_drop_links_id_fk" FOREIGN KEY ("drop_link_id") REFERENCES "public"."drop_links"("id") ON DELETE set null ON UPDATE no action;