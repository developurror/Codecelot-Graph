import { defineStore } from "pinia";
import { ref } from "vue";

// Auth store: who is signed in, and the login/logout actions.
export const useAuthStore = defineStore("auth", () => {
  const username = ref("");

  async function login(name: string) {
    const response = await fetch("/api/login", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    username.value = name;
    return response.ok;
  }

  function logout() {
    username.value = "";
  }

  return { username, login, logout };
});
