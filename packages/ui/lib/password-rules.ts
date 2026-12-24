/** What the server asks of a new password (api: modules/auth/auth.router.ts, resetSchema; password-rules.test.ts compares them). */
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

const RULES = {
  min: (v: string) => v.length >= PASSWORD_MIN,
  max: (v: string) => v.length <= PASSWORD_MAX,
  upper: (v: string) => /[A-Z]/.test(v),
  lower: (v: string) => /[a-z]/.test(v),
  digit: (v: string) => /[0-9]/.test(v),
};
export type PasswordRule = keyof typeof RULES;

export const unmetPasswordRules = (value: string): PasswordRule[] =>
  (Object.keys(RULES) as PasswordRule[]).filter((rule) => !RULES[rule](value));
