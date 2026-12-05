-- 档案新增 RPE 偏好：平时每组大约练到几分（7–10）；NULL = 不确定。
-- 只用于估算 e1RM 时补齐「离力竭还差几次」，不改变有效组数与吨位。

ALTER TABLE "user_profile" ADD COLUMN IF NOT EXISTS "default_rpe" real;
