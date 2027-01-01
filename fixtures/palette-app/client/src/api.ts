// Small API helper for the client.
export async function fetchPosts() {
  const response = await fetch("/api/posts");
  return response.json();
}

export async function deletePost(postId: number) {
  return fetch(`/api/posts/${postId}`, { method: "DELETE" });
}
