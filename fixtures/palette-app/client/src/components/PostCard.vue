<script setup lang="ts">
import { useAuthStore } from "../stores/auth";
import { deletePost } from "../api";

const props = defineProps<{
  postId: number;
  title: string;
  authorName: string;
}>();

const emit = defineEmits<{
  (event: "deleted", postId: number): void;
  (event: "opened", postId: number): void;
}>();

const auth = useAuthStore();

async function removePost() {
  await deletePost(props.postId);
  emit("deleted", props.postId);
}

function openPost() {
  emit("opened", props.postId);
}
</script>

<template>
  <article class="post-card">
    <h3>{{ title }}</h3>
    <p>by {{ authorName }}</p>
    <button type="button" @click="openPost">Open</button>
    <button type="button" @click="removePost">Delete</button>
    <button type="button" @click="auth.logout">Sign out</button>
  </article>
</template>
