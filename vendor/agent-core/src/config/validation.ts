interface IssueLike {
  path: readonly PropertyKey[];
  message: string;
}

interface ZodErrorLike {
  issues: readonly IssueLike[];
}

/** Formats Zod issues into a compact, readable single message. */
export function formatZodIssues(error: ZodErrorLike): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.map(String).join('.')}: ` : '';
      return `${path}${issue.message}`;
    })
    .join('; ');
}
