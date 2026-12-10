CREATE TABLE "clip_guest_tags" (
	"clip_id" text NOT NULL,
	"guest_id" uuid NOT NULL,
	CONSTRAINT "clip_guest_tags_clip_id_guest_id_pk" PRIMARY KEY("clip_id","guest_id")
);
--> statement-breakpoint
CREATE TABLE "tag_guests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "invites" ADD COLUMN "guest_id" uuid;--> statement-breakpoint
ALTER TABLE "clip_guest_tags" ADD CONSTRAINT "clip_guest_tags_clip_id_clips_id_fk" FOREIGN KEY ("clip_id") REFERENCES "public"."clips"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clip_guest_tags" ADD CONSTRAINT "clip_guest_tags_guest_id_tag_guests_id_fk" FOREIGN KEY ("guest_id") REFERENCES "public"."tag_guests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_guests" ADD CONSTRAINT "tag_guests_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "clip_guest_tags_guest_idx" ON "clip_guest_tags" USING btree ("guest_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tag_guests_owner_name_idx" ON "tag_guests" USING btree ("owner_id","name_key");--> statement-breakpoint
ALTER TABLE "invites" ADD CONSTRAINT "invites_guest_id_tag_guests_id_fk" FOREIGN KEY ("guest_id") REFERENCES "public"."tag_guests"("id") ON DELETE set null ON UPDATE no action;