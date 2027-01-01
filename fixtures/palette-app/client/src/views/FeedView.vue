<script setup lang="ts">
import { onMounted, ref } from "vue";
import PostCard from "../components/PostCard.vue";
import { fetchPosts } from "../api";

const posts = ref<Array<{ id: number; title: string }>>([]);

async function loadFeed() {
  posts.value = await fetchPosts();
}

onMounted(loadFeed);
</script>

<template>
  <main>
    <button type="button" @click="loadFeed">Refresh</button>
    <PostCard
      v-for="post in posts"
      :key="post.id"
      :post-id="post.id"
      :title="post.title"
      author-name="semy"
    />
  </main>
</template>
