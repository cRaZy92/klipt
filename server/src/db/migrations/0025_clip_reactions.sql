CREATE TABLE "clip_reactions" (
	"clip_id" text NOT NULL,
	"user_id" uuid,
	"visitor_id" text,
	"emoji" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clip_reactions_one_reactor" CHECK (("clip_reactions"."user_id" is null) <> ("clip_reactions"."visitor_id" is null))
);
--> statement-breakpoint
ALTER TABLE "clip_reactions" ADD CONSTRAINT "clip_reactions_clip_id_clips_id_fk" FOREIGN KEY ("clip_id") REFERENCES "public"."clips"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clip_reactions" ADD CONSTRAINT "clip_reactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "clip_reactions_user_idx" ON "clip_reactions" USING btree ("clip_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "clip_reactions_visitor_idx" ON "clip_reactions" USING btree ("clip_id","visitor_id");