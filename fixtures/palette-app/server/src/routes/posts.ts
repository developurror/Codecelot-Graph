// Route registrations for the fixture API. The graph wires client
// fetch calls to these route nodes and routes to their handlers.
declare const router: {
  get: (path: string, handler: unknown) => void;
  post: (path: string, handler: unknown) => void;
  delete: (path: string, handler: unknown) => void;
};

export function listPosts() {
  return [];
}

export function removePostById(postId: number) {
  return { deleted: postId };
}

export function loginUser(name: string) {
  return { name };
}

router.get("/api/posts", listPosts);
router.delete("/api/posts/:id", removePostById);
router.post("/api/login", loginUser);
