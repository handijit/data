/** A table name the package writes into SQL itself: letters, digits and underscores only. */
export const sqlName = (name: string): string => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    throw new TypeError(`"${name}" is not a plain SQL table name`);
  return name;
};

/** Any name SQLite holds, as SQL writes it. */
export const quoteName = (name: string): string =>
  `"${name.replaceAll('"', '""')}"`;
