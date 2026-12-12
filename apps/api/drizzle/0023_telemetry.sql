-- 用量埋点
-- 四张表：llm_call / retrieval_run / retrieval_candidate / turn_metric。
-- 🔴 只存 ID、枚举、数字：不存 query 原文、不存切片正文、不存对话内容。

CREATE TABLE IF NOT EXISTS "llm_call" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"stage" text NOT NULL,
	"label" text NOT NULL,
	"model" text NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"cost_cny" numeric(14, 6),
	"price_version" text,
	"key_source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "llm_call_created_index" ON "llm_call" ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "llm_call_user_created_index" ON "llm_call" ("user_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "llm_call_trace_index" ON "llm_call" ("trace_id");--> statement-breakpoint
ALTER TABLE "llm_call" ADD CONSTRAINT "llm_call_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "retrieval_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"surface" text NOT NULL,
	"query_hash" text NOT NULL,
	"embedding_model" text NOT NULL,
	"rerank_model" text NOT NULL,
	"rerank_degraded" boolean NOT NULL,
	"recalled_count" integer NOT NULL,
	"selected_count" integer NOT NULL,
	"knowledge_disabled" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "retrieval_run_created_index" ON "retrieval_run" ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "retrieval_run_trace_index" ON "retrieval_run" ("trace_id");--> statement-breakpoint
ALTER TABLE "retrieval_run" ADD CONSTRAINT "retrieval_run_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "retrieval_candidate" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"chunk_id" uuid,
	"source_id" uuid,
	"similarity" real NOT NULL,
	"rerank_score" real NOT NULL,
	"vector_rank" integer NOT NULL,
	"rerank_rank" integer,
	"selected" boolean NOT NULL,
	"cited" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "retrieval_candidate_run_index" ON "retrieval_candidate" ("run_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "retrieval_candidate_source_created_index" ON "retrieval_candidate" ("source_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "retrieval_candidate_chunk_created_index" ON "retrieval_candidate" ("chunk_id","created_at");--> statement-breakpoint
ALTER TABLE "retrieval_candidate" ADD CONSTRAINT "retrieval_candidate_run_id_retrieval_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "retrieval_run"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retrieval_candidate" ADD CONSTRAINT "retrieval_candidate_chunk_id_knowledge_chunk_id_fk" FOREIGN KEY ("chunk_id") REFERENCES "knowledge_chunk"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retrieval_candidate" ADD CONSTRAINT "retrieval_candidate_source_id_knowledge_source_id_fk" FOREIGN KEY ("source_id") REFERENCES "knowledge_source"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "turn_metric" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"conversation_id" uuid,
	"turn_id" text,
	"assessment_id" uuid,
	"intent" text,
	"card_kind" text,
	"surface" text NOT NULL,
	"has_source" boolean,
	"knowledge_disabled" boolean,
	"no_source_reason" text,
	"cited_chunk_ids" uuid[] DEFAULT '{}' NOT NULL,
	"outcome" text NOT NULL,
	"latency_ms" integer,
	"input_tokens" integer,
	"output_tokens" integer,
	"usage_incomplete" boolean DEFAULT false NOT NULL,
	"cost_cny" numeric(14, 6),
	"llm_calls" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "turn_metric_trace_unique" ON "turn_metric" ("trace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "turn_metric_user_created_index" ON "turn_metric" ("user_id","created_at");--> statement-breakpoint
ALTER TABLE "turn_metric" ADD CONSTRAINT "turn_metric_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turn_metric" ADD CONSTRAINT "turn_metric_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "conversation"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turn_metric" ADD CONSTRAINT "turn_metric_assessment_id_assessment_id_fk" FOREIGN KEY ("assessment_id") REFERENCES "assessment"("id") ON DELETE set null ON UPDATE no action;
