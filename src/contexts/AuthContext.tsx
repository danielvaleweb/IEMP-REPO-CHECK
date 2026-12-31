import React, { createContext, useContext, useEffect, useState, useMemo } from "react";
import {
  onAuthStateChanged,
  User,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut,
  setPersistence,
  browserLocalPersistence,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInAnonymously
} from "firebase/auth";
import { auth, db } from "@/lib/firebase";
import { doc, getDoc, setDoc, collection, addDoc, query, where, getDocs, onSnapshot } from "firebase/firestore";
import { firestoreService } from "@/services/firestoreService";

interface AuthContextType {
  user: any | null;
  profile: any | null;
  loading: boolean;
  login: () => Promise<void>;
  loginWithEmail: (email: string, password: string) => Promise<void>;
  signupWithEmail: (email: string, password: string, additionalData: any) => Promise<any>;
  loginAsGuest: (name: string, phone: string) => Promise<any>;
  logout: () => Promise<void>;
  isAdmin: boolean;
  isGuest: boolean;
  setCustomLogin: (status: boolean, userData?: any) => void;
  setProfile: (profile: any) => void;
  error: string | null;
  clearError: () => void;
}

export const MASTER_ADMIN_EMAILS = [
  "iempministerioprofecia@gmail.com",
  "danielvaleweb@gmail.com"
];

export function isMasterAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  return MASTER_ADMIN_EMAILS.includes(email.toLowerCase().trim());
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isCustomLoggedIn, setIsCustomLoggedIn] = useState(() => {
    return localStorage.getItem("adminLoggedIn") === "true";
  });
  const [customUserData, setCustomUserData] = useState<any | null>(() => {
    const saved = localStorage.getItem("customUserData");
    return saved ? JSON.parse(saved) : null;
  });

  useEffect(() => {
    // Check if cookies are enabled
    if (!navigator.cookieEnabled) {
      setError("Os cookies estão desativados no seu navegador. Ative-os para fazer login.");
    }

    // Ensure persistence is set to local
    setPersistence(auth, browserLocalPersistence).catch(err => {
      console.error("Erro ao definir persistência:", err);
    });

    // Check for redirect result on mount
    getRedirectResult(auth).then((result) => {
      if (result) {
        console.log("DEBUG: Login via redirecionamento concluído");
      }
    }).catch((error) => {
      console.error("DEBUG: Erro no retorno do redirecionamento:", error);
    });

    let profileUnsubscribe: (() => void) | null = null;

    const authUnsubscribe = onAuthStateChanged(auth, async (user) => {
      console.log("DEBUG: onAuthStateChanged disparado, user:", user?.email);
      setFirebaseUser(user);

      // Clean up previous profile listener if any
      if (profileUnsubscribe) {
        profileUnsubscribe();
        profileUnsubscribe = null;
      }

      if (user) {
        try {
          console.log("DEBUG: Iniciando listener de tempo real para perfil:", user.uid);

          const userRef = doc(db, "members", user.uid);
          const attemptedLinking = new Set<string>();

          profileUnsubscribe = onSnapshot(userRef, async (snapshot) => {
            let profileData: any = null;
            const rawData = snapshot.exists() ? snapshot.data() : null;
            const existingLinkedId = rawData?.linkedMemberId;

            if (snapshot.exists()) {
              profileData = { id: snapshot.id, ...rawData };
              if (existingLinkedId) {
                try {
                  const linkedRef = doc(db, "members", existingLinkedId);
                  const linkedSnap = await getDoc(linkedRef);
                  if (linkedSnap.exists()) {
                    profileData = { ...linkedSnap.data(), id: linkedSnap.id, uid: user.uid, linkedMemberId: existingLinkedId };
                  }
                } catch (e) {
                  console.warn("DEBUG: Erro ao buscar perfil vinculado:", e);
                }
              }
            }

            // RECUPERAÇÃO E VINCULAÇÃO DE PERFIL POR E-MAIL:
            // Executa no máximo UMA vez por sessão para impedir loops infinitos de leitura/escrita
            if (user.email && !existingLinkedId && !attemptedLinking.has(user.uid) && (!profileData || profileData.role === "Membro" || profileData.role === "Visitante" || profileData.status === "pending" || profileData.name === "Membro")) {
              attemptedLinking.add(user.uid);
              try {
                const normalizedEmail = user.email.toLowerCase().trim();
                let docs: any[] = [];

                let qExact = query(collection(db, "members"), where("email", "==", user.email));
                let qSnap = await getDocs(qExact);
                if (!qSnap.empty) {
                  docs = qSnap.docs.map(d => ({ id: d.id, ...d.data() })) as any[];
                } else {
                  const qLower = query(collection(db, "members"), where("email", "==", normalizedEmail));
                  qSnap = await getDocs(qLower);
                  if (!qSnap.empty) {
                    docs = qSnap.docs.map(d => ({ id: d.id, ...d.data() })) as any[];
                  }
                }

                // Encontra o cadastro original (diferente do próprio documento de autenticação recém-criado)
                const betterProfile = docs.find(d => d.id !== snapshot.id && d.role && d.role !== "Membro" && d.role !== "Visitante") ||
                                      docs.find(d => d.id !== snapshot.id && d.status === "active") ||
                                      docs.find(d => d.id !== snapshot.id && d.name && d.name !== "Membro") ||
                                      docs.find(d => d.id !== snapshot.id);

                if (betterProfile && betterProfile.id !== snapshot.id && betterProfile.id !== existingLinkedId) {
                  console.log("DEBUG: Perfil restaurado e vinculado permanentemente pelo e-mail:", betterProfile.name, betterProfile.role);
                  profileData = { ...betterProfile, id: betterProfile.id, uid: user.uid, linkedMemberId: betterProfile.id };

                  const nomeFinal = (betterProfile.name && betterProfile.name !== "Membro") ? betterProfile.name : (user.displayName || "Membro");

                  // Vincula permanentemente o UID de login com o cadastro original
                  await setDoc(userRef, {
                    email: user.email,
                    name: nomeFinal,
                    linkedMemberId: betterProfile.id,
                    role: betterProfile.role || "Membro",
                    status: betterProfile.status || "active",
                    updatedAt: new Date().toISOString()
                  }, { merge: true });
                }
              } catch (err) {
                console.error("DEBUG: Erro ao vincular perfil por e-mail:", err);
              }
            }

            if (profileData) {
              if (isMasterAdminEmail(user.email)) {
                const needsPromotion =
                  profileData.role !== "Administradores" ||
                  (profileData.status !== "active" && profileData.status !== "approved");
                if (needsPromotion) {
                  profileData = {
                    ...profileData,
                    role: "Administradores",
                    status: "active",
                  };
                  try {
                    await setDoc(userRef, {
                      email: user.email,
                      name: profileData.name || user.displayName || "Admin",
                      role: "Administradores",
                      status: "active",
                      updatedAt: new Date().toISOString()
                    }, { merge: true });
                  } catch (e) {
                    console.warn("DEBUG: Erro ao promover admin master no Firestore:", e);
                  }
                }
              }
              console.log("DEBUG: Perfil ativo final:", profileData.name, profileData.role);
              setProfile(profileData);
              firestoreService.clearCache("members");
            } else if (isMasterAdminEmail(user.email)) {
              console.log("DEBUG: Perfil não encontrado, criando admin.");
              const newProfile = {
                name: user.displayName || "Admin",
                email: user.email,
                role: "Administradores",
                status: "active",
                createdAt: new Date().toISOString()
              };
              await setDoc(userRef, newProfile);
              firestoreService.clearCache("members");
            } else {
              // Create a pending profile if missing for normal authenticated users (like Google users)
              if (user.email && !user.isAnonymous) {
                console.log("DEBUG: Perfil não encontrado para usuário autenticado, criando perfil pendente.");
                const newProfile = {
                  name: user.displayName || "Membro",
                  email: user.email,
                  role: "Membro",
                  status: "pending",
                  createdAt: new Date().toISOString()
                };
                await setDoc(userRef, newProfile);

                // Add a notification about the new Google signup
                try {
                  const notifRef = doc(collection(db, "notifications"));
                  await setDoc(notifRef, {
                    title: "Novo Cadastro (Google)",
                    message: `${newProfile.name} solicitou acesso ao painel via Google.`,
                    type: "registration",
                    memberId: user.uid,
                    read: false,
                    userId: "admin",
                    createdAt: new Date().toISOString()
                  });
                } catch (e) {
                  console.warn("Could not write notification for Google signup:", e);
                }

                firestoreService.clearCache("members");
              }
            }
            setLoading(false);
          }, (err) => {
            console.error("DEBUG: Erro no listener de perfil:", err);
            setLoading(false);
          });

        } catch (error) {
          console.error("DEBUG: Erro ao processar perfil no onAuthStateChanged:", error);
          setLoading(false);
        }
      } else {
        setProfile(null);
        setLoading(false);
      }
    });

    return () => {
      authUnsubscribe();
      if (profileUnsubscribe) profileUnsubscribe();
    };
  }, []);

  const login = async () => {
    setError(null);
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({
        prompt: 'select_account'
      });

      // Determine if it's mobile to prefer redirect
      const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
      const isWebview = navigator.userAgent.includes('wv') || (navigator.userAgent.includes('iPhone') && !navigator.userAgent.includes('Safari'));

      if (isMobile || isWebview) {
        console.log("DEBUG: Dispositivo móvel/webview detectado. Usando redirecionamento para evitar tela branca.");
        await signInWithRedirect(auth, provider);
        return;
      }

      console.log("DEBUG: Iniciando signInWithPopup...");
      try {
        const result = await signInWithPopup(auth, provider);
        console.log("DEBUG: signInWithPopup concluído com sucesso para:", result.user.email);
      } catch (popupError: any) {
        console.warn("DEBUG: Erro no popup (code):", popupError.code);

        // If popup is blocked, cancelled by system, or other issues, try redirect
        const shouldRedirect = [
          'auth/popup-blocked',
          'auth/cancelled-popup-request',
          'auth/popup-closed-by-user',
          'auth/internal-error',
          'auth/network-request-failed'
        ].includes(popupError.code);

        if (shouldRedirect) {
          console.log(`DEBUG: Erro ${popupError.code} detectado. Tentando signInWithRedirect como fallback...`);
          await signInWithRedirect(auth, provider);
        } else {
          setError(popupError.message);
        }
      }
    } catch (error: any) {
      console.error("DEBUG: Erro fatal no login:", error);
      let msg = error.message || "Erro desconhecido no login";
      if (error.code === 'auth/network-request-failed') {
        msg = "Falha na conexão com o Google. Verifique sua internet ou desative extensões como AdBlock que podem estar bloqueando o login.";
      }
      setError(msg);
    }
  };

  const loginWithEmail = async (email: string, password: string) => {
    setError(null);
    try {
      await signInWithEmailAndPassword(auth, email, password);
    } catch (error: any) {
      console.error("DEBUG: Erro fatal no login por email:", error);
      let msg = error.message || "Erro desconhecido no login";
      if (error.code === 'auth/invalid-credential' || error.code === 'auth/user-not-found' || error.code === 'auth/wrong-password') {
        msg = "E-mail ou senha incorretos!";
      } else if (error.code === 'auth/invalid-email') {
        msg = "E-mail inválido.";
      }
      setError(msg);
      throw error;
    }
  };

  const signupWithEmail = async (email: string, password: string, additionalData: any) => {
    setError(null);

    const newProfile = {
      name: additionalData.name,
      email: email,
      phone: additionalData.phone || "",
      birthDate: additionalData.birthDate || "",
      instagram: additionalData.instagram || "",
      profession: additionalData.profession || "",
      churchRole: additionalData.churchRole || "Membro",
      role: additionalData.role || "Membro",
      status: additionalData.status || "pending",
      hasDashboardAccess: false,
      createdAt: new Date().toISOString(),
      signupPassword: password
    };

    try {
      const userCred = await createUserWithEmailAndPassword(auth, email, password);
      const uid = userCred.user.uid;
      const userRef = doc(db, "members", uid);
      await setDoc(userRef, newProfile);

      const notifRef = doc(collection(db, "notifications"));
      await setDoc(notifRef, {
        title: "Novo Cadastro (Email)",
        message: `${newProfile.name} solicitou acesso ao painel com cargo de ${newProfile.churchRole}.`,
        type: "registration",
        memberId: uid,
        read: false,
        userId: "admin",
        createdAt: new Date().toISOString()
      });

      return userCred.user;
    } catch (error: any) {
      console.error("Erro no cadastro Auth:", error);
      let msg = error.message;
      if (error.code === 'auth/email-already-in-use') {
        msg = "E-mail já está em uso.";
      } else if (error.code === 'auth/invalid-email') {
        msg = "E-mail inválido.";
      } else if (error.code === 'auth/operation-not-allowed') {
        msg = "O login por email/senha está desabilitado no Firebase. Verifique as configurações.";
      }
      setError(msg);
      throw error;
    }
  };

  const loginAsGuest = async (name: string, phone: string) => {
    setError(null);
    try {
      const cleanPhone = phone.replace(/\D/g, '');
      const visitorId = `visitor_${cleanPhone}`;

      // 0. Sign in anonymously FIRST to have a valid session
      const userCred = await signInAnonymously(auth);
      const uid = userCred.user.uid;

      // 1. Check if a member with this phone already exists
      const visitorRef = doc(db, "members", visitorId);
      const visitorSnap = await getDoc(visitorRef);

      let existingProfile = null;
      if (visitorSnap.exists()) {
        existingProfile = { id: visitorSnap.id, ...visitorSnap.data() };
        console.log("Visitor identified by phone ID:", visitorId, existingProfile);
      }

      const lastVisit = new Date().toISOString();
      const canonicalProfile = {
        name: name || (existingProfile as any)?.name || "Visitante",
        phone: phone,
        role: "Visitante",
        status: (existingProfile as any)?.status || "visitor",
        email: (existingProfile as any)?.email || `${cleanPhone}@visitante.com`,
        createdAt: (existingProfile as any)?.createdAt || lastVisit,
        lastVisit: lastVisit,
        lgpdAccepted: (existingProfile as any)?.lgpdAccepted || false
      };

      try {
        // Save the canonical visitor document (unique by phone)
        await setDoc(visitorRef, canonicalProfile, { merge: true });

        // Save the session link (unique by anonymous UID)
        const sessionRef = doc(db, "members", uid);
        await setDoc(sessionRef, {
          linkedMemberId: visitorId,
          role: "Visitante",
          status: "visitor_session", // This keeps it out of the main dashboard list
          lastVisit: lastVisit
        }, { merge: true });

        // Only send notification if it's truly a new visitor (first time with this phone)
        if (!existingProfile) {
          const notifRef = doc(collection(db, "notifications"));
          await setDoc(notifRef, {
            title: "Novo Visitante (Aprovação Pendente)",
            message: `${name} acessou como visitante e aguarda aprovação de cadastro.`,
            type: "registration",
            memberId: visitorId,
            read: false,
            userId: "admin",
            createdAt: new Date().toISOString()
          });
        }
      } catch (e) {
        console.warn("Could not write to members or notifications:", e);
      }

      setProfile({ id: visitorId, ...canonicalProfile, uid: uid });
      return userCred.user;
    } catch (error: any) {
      console.error("Erro no login de visitante:", error);
      let msg = error.message;
      if (error.code === 'auth/operation-not-allowed' || error.code === 'auth/admin-restricted-operation') {
        msg = "O login de visitante (Visitante) está desabilitado. Peça ao administrador para ativar 'Anonymous' na aba Authentication do Firebase.";
      }
      setError(msg);
      throw error;
    }
  };

  const clearError = () => setError(null);

  const logout = async () => {
    if (firebaseUser) {
      await signOut(auth);
    }
    localStorage.removeItem("adminLoggedIn");
    localStorage.removeItem("customUserData");
    setIsCustomLoggedIn(false);
    setCustomUserData(null);
    window.location.href = "/";
  };

  const setCustomLogin = (status: boolean, userData?: any) => {
    setIsCustomLoggedIn(status);
    if (status) {
      localStorage.setItem("adminLoggedIn", "true");
      if (userData) {
        localStorage.setItem("customUserData", JSON.stringify(userData));
        setCustomUserData(userData);
      }
    } else {
      localStorage.removeItem("adminLoggedIn");
      localStorage.removeItem("customUserData");
      setCustomUserData(null);
    }
  };

  const isAdmin = isMasterAdminEmail(firebaseUser?.email) ||
    isMasterAdminEmail(auth.currentUser?.email) ||
    profile?.role === "Administradores" ||
    profile?.role === "admin" ||
    profile?.role === "Direção" ||
    profile?.role === "Desenvolvedor" ||
    customUserData?.role === "admin" ||
    customUserData?.role === "Administradores" ||
    (isCustomLoggedIn && !customUserData);

  const isGuest = profile?.role === "Visitante" || profile?.status === "visitor" || firebaseUser?.isAnonymous === true;

  useEffect(() => {
    console.log("DEBUG AuthContext State Update:", {
      firebaseUserEmail: firebaseUser?.email,
      firebaseUserEmailType: typeof firebaseUser?.email,
      authCurrentUserEmail: auth.currentUser?.email,
      profileRole: profile?.role,
      isAdmin,
      isEmailMatch: isMasterAdminEmail(firebaseUser?.email)
    });
  }, [firebaseUser, profile, isAdmin]);

  const user = useMemo(() => {
    return firebaseUser ? {
      ...firebaseUser,
      displayName: profile?.name || firebaseUser.displayName,
      photoURL: profile?.photoURL || firebaseUser.photoURL,
      uid: firebaseUser.uid,
      email: firebaseUser.email
    } : (isCustomLoggedIn ? {
      displayName: customUserData?.name || "Administrador",
      email: customUserData?.email || "admin@ministerioprofecia.com.br",
      photoURL: customUserData?.photoURL || "",
      uid: customUserData?.id || "admin"
    } : null);
  }, [firebaseUser, profile?.name, profile?.photoURL, isCustomLoggedIn, customUserData?.name, customUserData?.email, customUserData?.photoURL, customUserData?.id]);

  return (
    <AuthContext.Provider value={{ user, profile: profile || customUserData, setProfile, loading, login, loginAsGuest, loginWithEmail, signupWithEmail, logout, isAdmin, isGuest, setCustomLogin, error, clearError }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
