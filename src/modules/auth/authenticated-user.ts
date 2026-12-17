export type AuthenticatedUser = {
  uid: string;
  email: string;
  roles: string[];
  authTime?: number;
};
