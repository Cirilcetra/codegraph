import type { User } from "../types.js";
import { Calculator } from "../utils/math.js";

export class UserService {
  private calc = new Calculator();

  countActive(users: User[]): number {
    return users.reduce((acc) => this.calc.add(acc, 1), 0);
  }
}

export class AdminUserService extends UserService {
  override countActive(users: User[]): number {
    const base = super.countActive(users);
    return this.calc.multiply(base, 2);
  }
}
