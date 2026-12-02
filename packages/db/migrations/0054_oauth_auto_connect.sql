CREATE TABLE "oauth_auto_connect_optouts" (
	"user_id" uuid NOT NULL,
	"resource_config_id" uuid NOT NULL,
	"retry_after" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_auto_connect_optouts_user_id_resource_config_id_pk" PRIMARY KEY("user_id","resource_config_id")
);
--> statement-breakpoint
ALTER TABLE "resource_configs" ADD COLUMN "auto_connect_hash" text;--> statement-breakpoint
ALTER TABLE "resource_configs" ADD COLUMN "auto_connect_approved_by" uuid;--> statement-breakpoint
ALTER TABLE "resource_configs" ADD COLUMN "auto_connect_approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "oauth_auto_connect_optouts" ADD CONSTRAINT "oauth_auto_connect_optouts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_auto_connect_optouts" ADD CONSTRAINT "oauth_auto_connect_optouts_resource_config_id_resource_configs_id_fk" FOREIGN KEY ("resource_config_id") REFERENCES "public"."resource_configs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_configs" ADD CONSTRAINT "resource_configs_auto_connect_approved_by_users_id_fk" FOREIGN KEY ("auto_connect_approved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;