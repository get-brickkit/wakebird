/** The address in the email and the one the dashboard copies. */
export const inviteLink = (baseURL: string, id: string): string =>
    `${baseURL.replace(/\/+$/, "")}/invite/${id}`;
