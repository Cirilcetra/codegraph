import { UserService } from "./services/userService.js";
import { capitalize } from "./utils/string.js";

const service = new UserService();
const greeting = capitalize("hello");

export const bootstrap = () => {
  return { service, greeting };
};
