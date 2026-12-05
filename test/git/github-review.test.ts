import { afterEach, expect, test } from "bun:test";
import { staticCredentials } from "../../src/git/credentials";
import { FetchGitHubClient, GitHubError } from "../../src/git/github";

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

/** A fake GitHub that refuses inline comments on line 99 with 422, as GitHub does for lines outside the diff. */
function github(status = 200) {
  const posts: { path: string; body: { event: string; body: string; comments: { path: string; line: number; side: string; body: string }[] } }[] = [];
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as (typeof posts)[number]["body"];
      posts.push({ path: new URL(req.url).pathname, body });
      if (body.comments.some((c) => c.line === 99)) return Response.json({ message: "Unprocessable" }, { status: 422 });
      return Response.json({ id: 1 }, { status });
    },
  });
  return { posts, client: new FetchGitHubClient(staticCredentials("t"), `http://127.0.0.1:${server.port}`) };
}

test("a review only comments, with its comments on lines of the PR's new version", async () => {
  const g = github();
  await g.client.commentReview("you/site", 7, { body: "Looks right.", comments: [{ path: "hello.txt", line: 1, body: "Fine." }] });
  expect(g.posts).toEqual([
    { path: "/repos/you/site/pulls/7/reviews", body: { event: "COMMENT", body: "Looks right.", comments: [{ path: "hello.txt", line: 1, side: "RIGHT", body: "Fine." }] } },
  ]);
});

test("when GitHub refuses a comment's line, every comment goes in the review's body instead", async () => {
  const g = github();
  await g.client.commentReview("you/site", 7, { body: "Two things.", comments: [{ path: "a.ts", line: 99, body: "Off by one." }, { path: "b.ts", line: 2, body: "Rename." }] });
  expect(g.posts).toHaveLength(2);
  expect(g.posts[1]!.body).toEqual({ event: "COMMENT", body: "Two things.\n\n- `a.ts:99`: Off by one.\n- `b.ts:2`: Rename.", comments: [] });
});

test("a review GitHub won't take is an error", async () => {
  const g = github(403);
  await expect(g.client.commentReview("you/site", 7, { body: "x", comments: [] })).rejects.toThrow(GitHubError);
});
