import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  analyzeCodeFlow,
  buildReplayPlan,
  createScreenSignature,
  emptyFlowMemory,
  readScreenSource,
  screenSimilarity,
  upsertCheckpoint,
  FlowMemory
} from "../src/utils/flow-memory.js";
import { ServerConfig } from "../src/types.js";

test("screen signatures are stable and comparable across small runtime changes", () => {
  const first = createScreenSignature(`
    <hierarchy>
      <node class="android.widget.Button" text="İleri" clickable="true" resource-id="next_button" />
      <node class="android.widget.TextView" text="Binayı Kolayca Yönet" />
    </hierarchy>
  `);
  const second = createScreenSignature(`
    <hierarchy rotation="0">
      <node class="android.widget.Button" text="İleri" clickable="true" resource-id="next_button" bounds="[1,2][3,4]" />
      <node class="android.widget.TextView" text="Binayı Kolayca Yönet" focused="false" />
    </hierarchy>
  `);

  assert.equal(first.hash, second.hash);
  assert.equal(screenSimilarity(first, second), 1);
  assert.ok(first.clickableTexts.includes("İleri"));
});

test("replay plan starts from the matched historical checkpoint and stops at target", () => {
  const onboarding = createScreenSignature(
    `<hierarchy><node text="Binayı Kolayca Yönet" /><node text="İleri" clickable="true" /></hierarchy>`
  );
  const dues = createScreenSignature(
    `<hierarchy><node text="Şeffaf Aidat Takibi" /><node text="İleri" clickable="true" /></hierarchy>`
  );
  const login = createScreenSignature(
    `<hierarchy><node text="Giriş Yap" /><node text="Email" /></hierarchy>`
  );
  const memory: FlowMemory = {
    ...emptyFlowMemory(),
    checkpoints: [
      checkpoint("onboarding-1", "smoke", "Onboarding 1", 1, onboarding, "İleri"),
      checkpoint("onboarding-2", "smoke", "Onboarding 2", 2, dues, "İleri"),
      checkpoint("login", "smoke", "Login", 3, login)
    ],
    runs: [
      {
        id: "run-1",
        testName: "smoke",
        status: "passed",
        checkpointIds: ["onboarding-1", "onboarding-2", "login"],
        artifacts: [],
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:01:00.000Z"
      }
    ]
  };

  const plan = buildReplayPlan(memory, onboarding, {
    testName: "smoke",
    targetCheckpointId: "login"
  });

  assert.equal(plan.matched.checkpointId, "onboarding-1");
  assert.equal(plan.target.checkpointId, "login");
  assert.deepEqual(
    plan.actions.map((action) => action.args?.text),
    ["İleri", "İleri"]
  );
});

test("screenSimilarity returns 0 for two empty screens", () => {
  const emptyA = createScreenSignature("<hierarchy></hierarchy>");
  const emptyB = createScreenSignature("<hierarchy />");
  assert.equal(emptyA.tokens.length, 0);
  assert.equal(emptyB.tokens.length, 0);
  assert.equal(screenSimilarity(emptyA, emptyB), 0);
});

test("buildReplayPlan reports target_behind_current_screen instead of alreadyAtTarget when target precedes matched", () => {
  const onboarding = createScreenSignature(
    `<hierarchy><node text="Onboarding" /><node text="Next" clickable="true" /></hierarchy>`
  );
  const login = createScreenSignature(
    `<hierarchy><node text="Login" /><node text="Password" /></hierarchy>`
  );
  const memory: FlowMemory = {
    ...emptyFlowMemory(),
    checkpoints: [
      checkpoint("onboarding", "smoke", "Onboarding", 1, onboarding, "Next"),
      checkpoint("login", "smoke", "Login", 2, login)
    ]
  };

  const plan = buildReplayPlan(memory, login, {
    testName: "smoke",
    targetCheckpointId: "onboarding"
  });
  assert.equal(plan.matched.checkpointId, "login");
  assert.equal(plan.target.checkpointId, "onboarding");
  assert.equal(plan.alreadyAtTarget, false);
  assert.equal(plan.reason, "target_behind_current_screen");
  assert.deepEqual(plan.actions, []);
});

test("createScreenSignature collects clickableTexts for iOS interactive elements", () => {
  const signature = createScreenSignature(`
    <AppiumAUT>
      <XCUIElementTypeApplication name="SampleApp">
        <XCUIElementTypeButton type="XCUIElementTypeButton" label="Sign In" enabled="true" />
        <XCUIElementTypeOther accessible="true" enabled="true" name="Continue" />
        <XCUIElementTypeButton label="Disabled Action" enabled="false" />
      </XCUIElementTypeApplication>
    </AppiumAUT>
  `);
  assert.ok(signature.clickableTexts.includes("Sign In"));
  assert.ok(signature.clickableTexts.includes("Continue"));
  assert.equal(signature.clickableTexts.includes("Disabled Action"), false);
});

test("code-flow analysis detects common Flutter screens, routes, and visible texts", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-flow-"));
  await fs.writeFile(path.join(root, "pubspec.yaml"), "name: sample\n", "utf8");
  await fs.mkdir(path.join(root, "lib"));
  await fs.writeFile(
    path.join(root, "lib", "main.dart"),
    `
      class LoginScreen extends StatelessWidget {
        Widget build(context) => Text('Giriş Yap');
      }
      final routes = {
        '/login': (context) => LoginScreen(),
      };
      void next(context) {
        Navigator.pushNamed(context, '/login');
      }
    `,
    "utf8"
  );

  const analysis = await analyzeCodeFlow(config(root), { maxFiles: 20 });

  assert.equal(analysis.framework, "flutter");
  assert.ok(analysis.screens.some((screen) => screen.name === "LoginScreen"));
  assert.ok(
    analysis.routes.some((route) => route.route === "/login" && route.target === "LoginScreen")
  );
  assert.ok(analysis.transitions.some((transition) => transition.to === "/login"));
  assert.ok(analysis.visibleTexts.some((entry) => entry.text === "Giriş Yap"));
});

test("code-flow analysis detects native Android Gradle projects", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-flow-android-"));
  await fs.writeFile(path.join(root, "settings.gradle.kts"), 'include(":app")\n', "utf8");
  await fs.mkdir(path.join(root, "app", "src", "main", "java", "com", "example"), {
    recursive: true
  });
  await fs.writeFile(
    path.join(root, "app", "src", "main", "java", "com", "example", "MainActivity.kt"),
    `
      class MainActivity : Activity() {
        fun render() {
          loginButton.contentDescription = "Giriş Yap"
          startActivity(Intent(this, HomeActivity::class.java))
        }
      }
    `,
    "utf8"
  );

  const analysis = await analyzeCodeFlow(config(root), { maxFiles: 20 });

  assert.equal(analysis.framework, "android");
  assert.ok(analysis.screens.some((screen) => screen.name === "MainActivity"));
  assert.ok(analysis.transitions.some((transition) => transition.to === "HomeActivity"));
  assert.ok(analysis.visibleTexts.some((entry) => entry.text === "Giriş Yap"));
});

test("code-flow analysis detects React Native screens, routes, and visible texts", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-flow-rn-"));
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ dependencies: { "react-native": "0.76.5" } }),
    "utf8"
  );
  await fs.mkdir(path.join(root, "src"));
  await fs.writeFile(
    path.join(root, "src", "App.tsx"),
    `
      const LoginScreen = () => (
        <>
          <Text>Giriş Yap</Text>
          <TextInput accessibilityLabel="E-posta" placeholder="E-posta" testID="login.email" />
          <Pressable accessibilityLabel="Giriş Yap" testID="login.submit">
            <Text>Giriş Yap</Text>
          </Pressable>
        </>
      );
      const HomeScreen = () => <Text>Ana Sayfa</Text>;
      const Stack = createNativeStackNavigator();
      function RootNavigator() {
        return <Stack.Screen name="Login" component={LoginScreen} />;
      }
      function submit(navigation) {
        navigation.navigate("Home");
      }
    `,
    "utf8"
  );

  const analysis = await analyzeCodeFlow(config(root), { maxFiles: 20 });

  assert.equal(analysis.framework, "react-native");
  assert.ok(analysis.screens.some((screen) => screen.name === "LoginScreen"));
  assert.ok(
    analysis.routes.some((route) => route.route === "Login" && route.target === "LoginScreen")
  );
  assert.ok(analysis.transitions.some((transition) => transition.to === "Home"));
  assert.ok(analysis.visibleTexts.some((entry) => entry.text === "Giriş Yap"));
  assert.ok(analysis.visibleTexts.some((entry) => entry.text === "E-posta"));
});

test("createScreenSignature filters system UI and volatile dynamic noise", () => {
  const first = createScreenSignature(`
    <hierarchy>
      <node package="com.android.systemui" class="android.widget.TextView" text="12:34" />
      <XCUIElementTypeStatusBar type="XCUIElementTypeStatusBar" label="9:41 AM" />
      <node class="android.widget.TextView" text="12:34" />
      <node class="android.widget.TextView" text="98%" />
      <node class="android.widget.TextView" text="$12.99" />
      <node class="android.widget.TextView" text="₺150" />
      <node class="android.widget.TextView" text="550e8400-e29b-41d4-a716-446655440000" />
      <node class="android.widget.Button" text="Checkout" clickable="true" resource-id="btn_checkout" />
    </hierarchy>
  `);
  const second = createScreenSignature(`
    <hierarchy>
      <node package="com.android.systemui" class="android.widget.TextView" text="18:05" />
      <XCUIElementTypeStatusBar type="XCUIElementTypeStatusBar" label="6:05 PM" />
      <node class="android.widget.TextView" text="18:05" />
      <node class="android.widget.TextView" text="42%" />
      <node class="android.widget.TextView" text="$89.50" />
      <node class="android.widget.TextView" text="₺999" />
      <node class="android.widget.TextView" text="11111111-2222-3333-4444-555555555555" />
      <node class="android.widget.Button" text="Checkout" clickable="true" resource-id="btn_checkout" />
    </hierarchy>
  `);

  assert.equal(first.hash, second.hash);
  assert.equal(screenSimilarity(first, second), 1);
  assert.deepEqual(first.texts, ["Checkout"]);
});

test("weighted screenSimilarity prevents generic layout classes from falsely matching different screens", () => {
  const sharedLayouts = `
    <node class="android.widget.FrameLayout" />
    <node class="android.widget.LinearLayout" />
    <node class="android.view.ViewGroup" />
    <node class="android.widget.ScrollView" />
    <node class="android.widget.ImageView" />
    <node class="android.widget.TextView" />
  `;
  const login = createScreenSignature(`
    <hierarchy>
      ${sharedLayouts}
      <node class="android.widget.Button" text="Sign In" clickable="true" resource-id="btn_login" />
    </hierarchy>
  `);
  const settings = createScreenSignature(`
    <hierarchy>
      ${sharedLayouts}
      <node class="android.widget.Button" text="Notifications" clickable="true" resource-id="btn_notifications" />
    </hierarchy>
  `);

  assert.ok(screenSimilarity(login, settings) < 0.55);
});

test("buildReplayPlan expands multi-action actionsToNext and preserves fallbackLocators", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-flow-multi-"));
  const cfg = config(root);
  const startSig = createScreenSignature(
    `<hierarchy><node text="Start" clickable="true" /></hierarchy>`
  );
  const endSig = createScreenSignature(`<hierarchy><node text="Done" /></hierarchy>`);

  const first = await upsertCheckpoint(cfg, {
    id: "start",
    testName: "checkout",
    name: "Start",
    order: 1,
    signature: startSig,
    actionsToNext: [
      {
        tool: "appium.type_text",
        args: { locator: { strategy: "id", value: "coupon" }, text: "SAVE10" }
      },
      {
        tool: "appium.tap_by_text",
        args: { text: "Apply" },
        fallbackLocators: [{ strategy: "accessibility id", value: "apply_btn" }]
      }
    ]
  });
  await upsertCheckpoint(cfg, {
    id: "end",
    testName: "checkout",
    name: "End",
    order: 2,
    signature: endSig
  });

  // Verify atomic write left no temporary files behind
  const flowFiles = await fs.readdir(path.dirname(first.memoryPath));
  assert.deepEqual(flowFiles, ["memory.json"]);

  const memory: FlowMemory = JSON.parse(await fs.readFile(first.memoryPath, "utf8")) as FlowMemory;
  const plan = buildReplayPlan(memory, startSig, {
    testName: "checkout",
    targetCheckpointId: "end"
  });
  assert.equal(plan.actions.length, 2);
  assert.equal(plan.actions[0].tool, "appium.type_text");
  assert.equal(plan.actions[1].tool, "appium.tap_by_text");
  assert.deepEqual(plan.actions[1].fallbackLocators, [
    { strategy: "accessibility id", value: "apply_btn" }
  ]);
});

test("analyzeCodeFlow parses multi-line Flutter routes, skips generated files, resolves ARB i18n, and supports projectDir", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-flow-flutter-multi-"));
  const sub = path.join(root, "mobile-app");
  await fs.mkdir(path.join(sub, "lib", "l10n"), { recursive: true });
  await fs.writeFile(path.join(sub, "pubspec.yaml"), "name: sample_flutter\n", "utf8");
  await fs.writeFile(
    path.join(sub, "lib", "l10n", "app_en.arb"),
    JSON.stringify({
      "@@locale": "en",
      checkoutTitle: "Complete Order",
      payNow: "Pay Now"
    }),
    "utf8"
  );
  await fs.writeFile(
    path.join(sub, "lib", "generated.g.dart"),
    `class IgnoredGeneratedScreen extends StatelessWidget {}`,
    "utf8"
  );
  await fs.writeFile(
    path.join(sub, "lib", "router.dart"),
    `
      class AppShell extends HookConsumerWidget {}

      @RoutePage()
      class ProfileScreen extends ConsumerStatefulWidget {}

      final router = GoRouter(
        routes: [
          ShellRoute(
            builder: (context, state, child) => AppShell(child: child),
            routes: [
              GoRoute(
                path: '/checkout',
                name: 'checkout',
                builder: (context, state) => CheckoutScreen(),
              ),
            ],
          ),
        ],
      );

      class CartScreen extends ConsumerStatefulWidget {
        Widget build(context) {
          final title = AppLocalizations.of(context)!.checkoutTitle;
          final btn = l10n.payNow;
          Navigator.push(
            context,
            MaterialPageRoute(
              builder: (context) => CheckoutScreen(),
            ),
          );
          return Text('Cart');
        }
      }
    `,
    "utf8"
  );

  const analysis = await analyzeCodeFlow(config(root), { projectDir: "mobile-app" });

  assert.equal(analysis.framework, "flutter");
  assert.equal(analysis.i18nCount, 2);
  assert.equal(
    analysis.screens.some((screen) => screen.name === "IgnoredGeneratedScreen"),
    false
  );
  assert.ok(analysis.screens.some((screen) => screen.name === "ProfileScreen"));
  assert.ok(analysis.screens.some((screen) => screen.name === "AppShell"));
  assert.ok(
    analysis.routes.some(
      (route) => route.route === "/checkout" && route.target === "CheckoutScreen"
    )
  );
  assert.ok(
    analysis.routes.some((route) => route.route === "(shell)" && route.target === "AppShell")
  );
  assert.ok(
    analysis.transitions.some(
      (transition) =>
        transition.from === "CartScreen" &&
        transition.to === "CheckoutScreen" &&
        transition.trigger === "navigator.push"
    )
  );
  assert.ok(analysis.visibleTexts.some((entry) => entry.text === "Complete Order"));
  assert.ok(analysis.visibleTexts.some((entry) => entry.text === "Pay Now"));

  await assert.rejects(() => analyzeCodeFlow(config(root), { projectDir: "../outside" }));
});

test("analyzeCodeFlow parses React Native multi-line navigators, Expo Router file routes, and JSON i18n", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-flow-expo-"));
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ dependencies: { expo: "52.0.0", "expo-router": "4.0.0" } }),
    "utf8"
  );
  await fs.mkdir(path.join(root, "app", "(tabs)"), { recursive: true });
  await fs.mkdir(path.join(root, "locales"), { recursive: true });
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.writeFile(
    path.join(root, "locales", "en.json"),
    JSON.stringify({ profile: { editButton: "Edit Profile" } }),
    "utf8"
  );
  await fs.writeFile(
    path.join(root, "app", "_layout.tsx"),
    `export default function RootLayout() { return null; }`,
    "utf8"
  );
  await fs.writeFile(
    path.join(root, "app", "+not-found.tsx"),
    `export default function NotFound() { return null; }`,
    "utf8"
  );
  await fs.writeFile(
    path.join(root, "app", "(tabs)", "profile.tsx"),
    `
      export default function ProfileScreen() {
        const label = t('profile.editButton');
        router.push('/settings');
        return <Text>Profile</Text>;
      }
    `,
    "utf8"
  );
  await fs.writeFile(
    path.join(root, "src", "Nav.tsx"),
    `
      function MainNavigator() {
        return (
          <NativeStack.Screen
            name="Billing"
            component={BillingScreen}
          />
        );
      }
      function BillingScreen({ navigation }) {
        navigation.reset({
          index: 0,
          routes: [{ name: "Receipt" }]
        });
      }
    `,
    "utf8"
  );

  const analysis = await analyzeCodeFlow(config(root));

  assert.equal(analysis.framework, "react-native");
  assert.ok(analysis.i18nCount >= 1);
  assert.ok(analysis.routes.some((route) => route.route === "/(tabs)/profile"));
  assert.equal(
    analysis.routes.some(
      (route) => route.route.includes("_layout") || route.route.includes("+not-found")
    ),
    false
  );
  assert.ok(
    analysis.routes.some((route) => route.route === "Billing" && route.target === "BillingScreen")
  );
  assert.ok(
    analysis.transitions.some(
      (transition) =>
        transition.from === "ProfileScreen" &&
        transition.to === "/settings" &&
        transition.trigger === "expo-router"
    )
  );
  assert.ok(
    analysis.transitions.some(
      (transition) =>
        transition.from === "BillingScreen" &&
        transition.to === "Receipt" &&
        transition.trigger === "react-navigation.reset"
    )
  );
  assert.ok(analysis.visibleTexts.some((entry) => entry.text === "Edit Profile"));
});

test("analyzeCodeFlow parses Android Compose, Navigation XML, and strings.xml", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-flow-compose-"));
  await fs.writeFile(path.join(root, "settings.gradle.kts"), 'include(":app")\n', "utf8");
  await fs.mkdir(path.join(root, "app", "src", "main", "res", "values"), { recursive: true });
  await fs.mkdir(path.join(root, "app", "src", "main", "res", "navigation"), { recursive: true });
  await fs.mkdir(path.join(root, "app", "src", "main", "java", "com", "demo"), { recursive: true });

  await fs.writeFile(
    path.join(root, "app", "src", "main", "res", "values", "strings.xml"),
    `<resources><string name="confirm_order">Confirm Order</string></resources>`,
    "utf8"
  );
  await fs.writeFile(
    path.join(root, "app", "src", "main", "res", "navigation", "nav_graph.xml"),
    `
      <navigation>
        <fragment android:id="@+id/loginFragment" android:name="com.demo.LoginFragment">
          <action android:id="@+id/action_login_to_home" app:destination="@id/homeFragment" />
        </fragment>
        <fragment android:id="@+id/homeFragment" android:name="com.demo.HomeFragment" android:label="@string/confirm_order" />
      </navigation>
    `,
    "utf8"
  );
  await fs.writeFile(
    path.join(root, "app", "src", "main", "java", "com", "demo", "AppNav.kt"),
    `
      @Composable
      fun CatalogScreen(navController: NavController) {
        val label = getString(R.string.confirm_order)
        navController.navigate("checkout")
      }
      fun graph() {
        composable("checkout") {
          CheckoutScreen()
        }
      }
    `,
    "utf8"
  );

  const analysis = await analyzeCodeFlow(config(root));

  assert.equal(analysis.framework, "android");
  assert.equal(analysis.i18nCount, 1);
  assert.ok(
    analysis.routes.some((route) => route.route === "checkout" && route.target === "CheckoutScreen")
  );
  assert.ok(
    analysis.transitions.some(
      (transition) =>
        transition.from === "CatalogScreen" &&
        transition.to === "checkout" &&
        transition.trigger === "compose.navigate"
    )
  );
  assert.ok(
    analysis.transitions.some(
      (transition) =>
        transition.from === "LoginFragment" &&
        transition.to === "HomeFragment" &&
        transition.trigger === "nav_xml:action_login_to_home"
    )
  );
  assert.ok(analysis.visibleTexts.some((entry) => entry.text === "Confirm Order"));
});

test("analyzeCodeFlow parses iOS SwiftUI/UIKit and Localizable.strings", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-flow-ios-"));
  await fs.mkdir(path.join(root, "ios", "en.lproj"), { recursive: true });
  await fs.writeFile(
    path.join(root, "ios", "en.lproj", "Localizable.strings"),
    `"save_profile" = "Save Profile";\n`,
    "utf8"
  );
  await fs.writeFile(
    path.join(root, "ios", "ProfileView.swift"),
    `
      struct ProfileView: View {
        let saveText = NSLocalizedString("save_profile", comment: "")
        var body: some View {
          NavigationLink(destination: EditProfileView()) {
            Text("Edit")
          }
          .navigationDestination(for: AccountRoute.self) { _ in
            AccountDetailView()
          }
          .sheet(isPresented: $showHelp) {
            HelpSheet()
          }
        }
      }
      class LegacySettingsViewController: UIViewController {}
    `,
    "utf8"
  );

  const analysis = await analyzeCodeFlow(config(root));

  assert.equal(analysis.framework, "ios");
  assert.equal(analysis.i18nCount, 1);
  assert.ok(analysis.screens.some((screen) => screen.name === "ProfileView"));
  assert.ok(analysis.screens.some((screen) => screen.name === "LegacySettingsViewController"));
  assert.ok(
    analysis.routes.some(
      (route) => route.route === "AccountRoute" && route.target === "AccountDetailView"
    )
  );
  assert.ok(
    analysis.transitions.some(
      (transition) =>
        transition.from === "ProfileView" &&
        transition.to === "EditProfileView" &&
        transition.trigger === "swiftui.NavigationLink"
    )
  );
  assert.ok(
    analysis.transitions.some(
      (transition) =>
        transition.from === "ProfileView" &&
        transition.to === "HelpSheet" &&
        transition.trigger === "swiftui.sheet"
    )
  );
  assert.ok(analysis.visibleTexts.some((entry) => entry.text === "Save Profile"));
});

test("readScreenSource allows files under artifactsDir and blocks paths outside workspaceRoot", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-flow-path-"));
  const outsideArtifacts = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-flow-artifacts-"));
  const cfg = { ...config(root), artifactsDir: outsideArtifacts };
  const artifactXml = path.join(outsideArtifacts, "captured.xml");
  await fs.writeFile(artifactXml, '<hierarchy><node text="OK" /></hierarchy>', "utf8");

  const loaded = await readScreenSource(cfg, { sourcePath: artifactXml });
  assert.ok(loaded.includes('text="OK"'));

  await assert.rejects(() =>
    readScreenSource(cfg, { sourcePath: path.join(os.tmpdir(), "non-workspace.xml") })
  );
});

test("analyzeCodeFlow sets parserMode to ast, resolves cross-file constants, composes nested GoRoutes, and ignores comments", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-flow-ast-flutter-"));
  await fs.writeFile(path.join(root, "pubspec.yaml"), "name: ast_flutter\n", "utf8");
  await fs.mkdir(path.join(root, "lib"), { recursive: true });
  await fs.writeFile(
    path.join(root, "lib", "routes.dart"),
    `
      class Routes {
        static const orders = '/orders';
        static const profile = '/profile';
      }
    `,
    "utf8"
  );
  await fs.writeFile(
    path.join(root, "lib", "home_screen.dart"),
    `
      // class CommentedScreen extends StatelessWidget {
      //   Widget build(context) => Text('Commented Text');
      // }
      /*
        final fakeRouter = GoRouter(
          routes: [
            GoRoute(path: '/fake', builder: (context, state) => FakeScreen()),
          ],
        );
      */
      final appRouter = GoRouter(
        routes: [
          GoRoute(
            path: Routes.orders,
            builder: (context, state) => OrdersScreen(),
            routes: [
              GoRoute(
                path: ':id',
                builder: (context, state) => OrderDetailScreen(),
              ),
            ],
          ),
        ],
      );

      class HomeScreen extends StatelessWidget {
        Widget build(context) {
          // context.go('/commented-nav');
          context.go(Routes.profile);
          return Text('Welcome Back');
        }
      }
    `,
    "utf8"
  );

  const analysis = await analyzeCodeFlow(config(root));

  assert.equal(analysis.parserMode, "ast");
  assert.equal(analysis.framework, "flutter");
  assert.ok(analysis.screens.some((s) => s.name === "HomeScreen"));
  assert.equal(
    analysis.screens.some((s) => s.name === "CommentedScreen"),
    false
  );
  assert.ok(analysis.routes.some((r) => r.route === "/orders" && r.target === "OrdersScreen"));
  assert.ok(
    analysis.routes.some((r) => r.route === "/orders/:id" && r.target === "OrderDetailScreen")
  );
  assert.equal(
    analysis.routes.some((r) => r.route === "/fake" || r.route === ":id"),
    false
  );
  assert.ok(
    analysis.transitions.some(
      (t) => t.from === "HomeScreen" && t.to === "/profile" && t.trigger === "go_router"
    )
  );
  assert.equal(
    analysis.transitions.some((t) => t.to === "/commented-nav"),
    false
  );
  assert.ok(analysis.visibleTexts.some((v) => v.text === "Welcome Back"));
  assert.equal(
    analysis.visibleTexts.some((v) => v.text === "Commented Text"),
    false
  );
});

test("analyzeCodeFlow resolves cross-file React Native constants and v7 static navigators while ignoring comments", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-flow-ast-rn-"));
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ dependencies: { "react-native": "0.76.5" } }),
    "utf8"
  );
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.writeFile(
    path.join(root, "src", "routes.ts"),
    `
      export const ROUTES = {
        checkout: "/checkout",
        profile: "/profile"
      } as const;
    `,
    "utf8"
  );
  await fs.writeFile(
    path.join(root, "src", "CartScreen.tsx"),
    `
      /*
        const GhostScreen = () => <Text>Ghost Label</Text>;
        navigation.navigate("GhostRoute");
      */
      export function CartScreen({ navigation }) {
        navigation.navigate(ROUTES.checkout);
        return <Text>Shopping Cart</Text>;
      }

      const RootStack = createNativeStackNavigator({
        screens: {
          Home: HomeScreen,
          Profile: {
            screen: ProfileScreen
          }
        }
      });
    `,
    "utf8"
  );

  const analysis = await analyzeCodeFlow(config(root));

  assert.equal(analysis.parserMode, "ast");
  assert.equal(analysis.framework, "react-native");
  assert.ok(analysis.screens.some((s) => s.name === "CartScreen"));
  assert.equal(
    analysis.screens.some((s) => s.name === "GhostScreen"),
    false
  );
  assert.ok(analysis.routes.some((r) => r.route === "Home" && r.target === "HomeScreen"));
  assert.ok(analysis.routes.some((r) => r.route === "Profile" && r.target === "ProfileScreen"));
  assert.ok(
    analysis.transitions.some(
      (t) => t.from === "CartScreen" && t.to === "/checkout" && t.trigger === "react-navigation"
    )
  );
  assert.equal(
    analysis.transitions.some((t) => t.to === "GhostRoute"),
    false
  );
  assert.ok(analysis.visibleTexts.some((v) => v.text === "Shopping Cart"));
  assert.equal(
    analysis.visibleTexts.some((v) => v.text === "Ghost Label"),
    false
  );
});

function checkpoint(
  id: string,
  testName: string,
  name: string,
  order: number,
  signature: ReturnType<typeof createScreenSignature>,
  nextText?: string
) {
  return {
    id,
    testName,
    name,
    order,
    signature,
    actionToNext: nextText ? { tool: "appium.tap_by_text", args: { text: nextText } } : undefined,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

function config(root: string): ServerConfig {
  return {
    securityMode: "trusted",
    workspaceRoot: root,
    artifactsDir: path.join(root, ".mobiloop"),
    runId: undefined,
    maxCommandMs: 120_000,
    maxOutputBytes: 1_048_576,
    maxFixAttempts: 3,
    maxTestIterations: 5,
    maxRuntimeMinutes: 30,
    allowedBranchPattern: "^feature/ai-[A-Za-z0-9._/-]+$",
    appiumServerUrl: "http://127.0.0.1:4723",
    adbPath: "adb",
    emulatorPath: "emulator",
    xcrunPath: "xcrun",
    xcodebuildPath: "xcodebuild",
    sqlitePath: "sqlite3",
    apiAllowlist: ["http://127.0.0.1:*", "http://localhost:*"],
    appiumAllowlist: ["http://127.0.0.1:*", "http://localhost:*"],
    forbiddenPathGlobs: [".env", ".env.*"],
    toolPolicies: {},
    requireApproval: false,
    redactArtifacts: true
  };
}
