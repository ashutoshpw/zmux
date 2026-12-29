import { organization, twoFactor } from "better-auth/plugins";

export function plugins() {
  return [twoFactor({ issuer: "zmux" }), organization({ membershipLimit: 100 })];
}
