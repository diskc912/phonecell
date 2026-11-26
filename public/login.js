import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.1.0/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, inMemoryPersistence, setPersistence, signInWithPopup, signOut
} from 'https://www.gstatic.com/firebasejs/13.1.0/firebase-auth.js';

const auth = getAuth(initializeApp({
  apiKey: 'AIzaSyAcndhDNhsCeUf8AajXUsddXxBwbytHrQc',
  authDomain: 'phonecel-ddf95.firebaseapp.com',
  projectId: 'phonecel-ddf95',
  appId: '1:593169690389:web:2f7c93d9a7f3e90574031c'
}));
const button = document.querySelector('#google');
const status = document.querySelector('#login-status');
const provider = new GoogleAuthProvider();
const ready = setPersistence(auth, inMemoryPersistence);

button.addEventListener('click', async () => {
  button.disabled = true;
  status.textContent = 'Opening Google sign-in…';
  try {
    await ready;
    const { user } = await signInWithPopup(auth, provider);
    const token = await user.getIdToken();
    const response = await fetch('/api/session', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}'
    });
    if (!response.ok) throw new Error((await response.json()).error);
    await signOut(auth).catch(() => {});
    location.replace('/');
  } catch (error) {
    status.textContent = {
      'auth/popup-blocked': 'Allow popups for this site, then try again.',
      'auth/popup-closed-by-user': 'The Google sign-in window was closed.',
      'auth/unauthorized-domain': 'This dashboard hostname needs to be authorized for Google sign-in.'
    }[error.code] || (error.code ? 'Google sign-in failed. Try again.' : error.message);
    button.disabled = false;
  }
});
