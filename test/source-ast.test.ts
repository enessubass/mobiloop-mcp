import assert from "node:assert/strict";
import test from "node:test";
import {
  collectProjectStringConstants,
  extractAstFlow,
  extractStringConstants,
  tokenizeSource
} from "../src/utils/source-ast.js";

test("tokenizeSource preserves 1-based lines, handles escaped/triple/template strings, and skips nested comments", () => {
  const swiftCode = `
    // single-line comment with "string" and 123
    /* outer comment
       /* nested comment
          struct GhostView: View {}
       */
       still commented out!
    */
    let msg = "Hello \\"Swift\\""
    let multi = """
      Line one
      Line two
    """
    let count = 42
  `;
  const swiftTokens = tokenizeSource(swiftCode, ".swift");
  assert.equal(
    swiftTokens.some((t) => t.value === "GhostView" || t.value === "still"),
    false
  );
  const msgToken = swiftTokens.find((t) => t.kind === "string" && t.value.includes("Swift"));
  assert.ok(msgToken);
  assert.equal(msgToken.value, 'Hello "Swift"');
  assert.equal(msgToken.line, 9);

  const multiToken = swiftTokens.find((t) => t.kind === "string" && t.value.includes("Line one"));
  assert.ok(multiToken);
  assert.equal(multiToken.line, 10);

  const numToken = swiftTokens.find((t) => t.kind === "number");
  assert.ok(numToken);
  assert.equal(numToken.value, "42");
  assert.equal(numToken.line, 14);

  const tsCode = `
    const escaped = 'It\\'s ok';
    const tpl = \`/orders/\${id}\`;
    const dartRaw = 'plain';
  `;
  const tsTokens = tokenizeSource(tsCode, ".ts");
  assert.ok(tsTokens.some((t) => t.kind === "string" && t.value === "It's ok"));
  assert.ok(tsTokens.some((t) => t.kind === "template" && t.value === "/orders/${id}"));

  const dartCode = `
    final triple = '''
      hello '' world
    ''';
    final raw = r'C:\\Users\\demo';
  `;
  const dartTokens = tokenizeSource(dartCode, ".dart");
  assert.ok(dartTokens.some((t) => t.kind === "string" && t.value.includes("hello '' world")));
  assert.ok(dartTokens.some((t) => t.kind === "string" && t.value === "C:\\Users\\demo"));
});

test("commented-out screens, GoRoutes, transitions, and UI texts are completely ignored", () => {
  const dartSource = `
    // class CommentedLineScreen extends StatelessWidget {
    //   Widget build(context) => Text('Fake Line Label');
    // }
    /*
      class CommentedBlockScreen extends StatefulWidget {}
      final fakeRouter = GoRouter(
        routes: [
          GoRoute(
            path: '/fake-route',
            builder: (context, state) => FakeScreen(),
          ),
        ],
      );
      void fakeNav(context) {
        context.go('/fake-nav');
        Navigator.pushNamed(context, '/fake-push');
        Text("Fake Block Text");
      }
    */
    class RealHomeScreen extends StatelessWidget {
      Widget build(context) {
        // context.go('/ignored-inside-method');
        return ElevatedButton(
          onPressed: () => context.go('/real-next'),
          child: Text('Real Label'),
        );
      }
    }
  `;
  const dartAst = extractAstFlow("lib/home.dart", dartSource);
  assert.deepEqual(
    dartAst.screens.map((s) => s.name),
    ["RealHomeScreen"]
  );
  assert.equal(dartAst.routes.length, 0);
  assert.deepEqual(
    dartAst.transitions.map((t) => t.to),
    ["/real-next"]
  );
  assert.deepEqual(
    dartAst.visibleTexts.map((v) => v.text),
    ["Real Label"]
  );

  const rnSource = `
    // const FakeScreen = () => <Text>Fake Line Text</Text>;
    /*
      function CommentedScreen({ navigation }) {
        navigation.navigate("FakeDest");
        return <Text title="Fake Title">Fake Block Text</Text>;
      }
      <Stack.Screen name="FakeRoute" component={FakeScreen} />
    */
    export function RealCartScreen({ navigation }) {
      // navigation.navigate("IgnoredDest");
      navigation.navigate("Checkout");
      return (
        <View>
          <Text>Your Cart</Text>
          <TextInput placeholder="Promo code" accessibilityLabel="Coupon Input" />
        </View>
      );
    }
  `;
  const rnAst = extractAstFlow("src/CartScreen.tsx", rnSource);
  assert.deepEqual(
    rnAst.screens.map((s) => s.name),
    ["RealCartScreen"]
  );
  assert.equal(rnAst.routes.length, 0);
  assert.deepEqual(
    rnAst.transitions.map((t) => ({ from: t.from, to: t.to })),
    [{ from: "RealCartScreen", to: "Checkout" }]
  );
  assert.ok(rnAst.visibleTexts.some((v) => v.text === "Your Cart"));
  assert.ok(rnAst.visibleTexts.some((v) => v.text === "Promo code"));
  assert.ok(rnAst.visibleTexts.some((v) => v.text === "Coupon Input"));
  assert.equal(
    rnAst.visibleTexts.some((v) => v.text.includes("Fake")),
    false
  );
});

test("extractStringConstants resolves top-level and scoped constants across Dart, TS, Kotlin, and Swift", () => {
  const dartConstants = extractStringConstants(
    tokenizeSource(
      `
        const kLogin = '/login';
        class Routes {
          static const profile = '/profile';
          static const String settings = '/settings';
        }
      `,
      ".dart"
    )
  );
  assert.equal(dartConstants["kLogin"], "/login");
  assert.equal(dartConstants["Routes.profile"], "/profile");
  assert.equal(dartConstants["profile"], "/profile");
  assert.equal(dartConstants["Routes.settings"], "/settings");

  const tsConstants = extractStringConstants(
    tokenizeSource(
      `
        export const LOGIN_ROUTE = "/login";
        export const ROUTES = {
          checkout: "/checkout",
          nested: {
            receipt: "/checkout/receipt"
          }
        } as const;
        enum TabRoute {
          Home = "HomeTab"
        }
      `,
      ".ts"
    )
  );
  assert.equal(tsConstants["LOGIN_ROUTE"], "/login");
  assert.equal(tsConstants["ROUTES.checkout"], "/checkout");
  assert.equal(tsConstants["checkout"], "/checkout");
  assert.equal(tsConstants["ROUTES.nested.receipt"], "/checkout/receipt");
  assert.equal(tsConstants["TabRoute.Home"], "HomeTab");

  const ktConstants = extractStringConstants(
    tokenizeSource(
      `
        object Destinations {
          const val HOME = "home"
          const val PROFILE: String = "profile"
        }
        sealed class Screen(val route: String) {
          object Orders : Screen("orders")
        }
      `,
      ".kt"
    )
  );
  assert.equal(ktConstants["Destinations.HOME"], "home");
  assert.equal(ktConstants["HOME"], "home");
  assert.equal(ktConstants["Destinations.PROFILE"], "profile");
  assert.equal(ktConstants["Screen.Orders"], "orders");
  assert.equal(ktConstants["Screen.Orders.route"], "orders");

  const swiftConstants = extractStringConstants(
    tokenizeSource(
      `
        enum AppRoute: String {
          case settings = "settings"
          case profile = "profile"
          case billing
        }
      `,
      ".swift"
    )
  );
  assert.equal(swiftConstants["AppRoute.settings"], "settings");
  assert.equal(swiftConstants["settings"], "settings");
  assert.equal(swiftConstants["AppRoute.profile"], "profile");
  assert.equal(swiftConstants["AppRoute.billing"], "billing");
});

test("cross-file constant resolution works across Flutter, React Native, Kotlin, and Swift", () => {
  // Flutter: routes.dart -> home_screen.dart
  const flutterFiles = [
    {
      filePath: "lib/routes.dart",
      content: `
        class Routes {
          static const profile = '/profile';
          static const settings = '/settings';
        }
      `
    },
    {
      filePath: "lib/home_screen.dart",
      content: `
        class HomeScreen extends StatelessWidget {
          Widget build(context) {
            return Column(
              children: [
                ElevatedButton(
                  onPressed: () => context.go(Routes.profile),
                  child: Text('Open Profile'),
                ),
                ElevatedButton(
                  onPressed: () => Navigator.pushNamed(context, Routes.settings),
                  child: Text('Open Settings'),
                ),
              ],
            );
          }
        }
      `
    }
  ];
  const flutterSymbols = collectProjectStringConstants(flutterFiles);
  const flutterHome = extractAstFlow(
    flutterFiles[1].filePath,
    flutterFiles[1].content,
    flutterSymbols
  );
  assert.ok(
    flutterHome.transitions.some(
      (t) => t.from === "HomeScreen" && t.to === "/profile" && t.trigger === "go_router"
    )
  );
  assert.ok(
    flutterHome.transitions.some(
      (t) => t.from === "HomeScreen" && t.to === "/settings" && t.trigger === "navigator.pushNamed"
    )
  );

  // React Native: routes.ts -> CartScreen.tsx
  const rnFiles = [
    {
      filePath: "src/routes.ts",
      content: `
        export const ROUTES = {
          checkout: '/checkout',
          profile: '/profile'
        } as const;
      `
    },
    {
      filePath: "src/CartScreen.tsx",
      content: `
        export function CartScreen({ navigation }) {
          const goCheckout = () => navigation.navigate(ROUTES.checkout);
          const pushCheckout = () => router.push(ROUTES.checkout);
          return (
            <Stack.Screen
              name={ROUTES.profile}
              component={ProfileScreen}
            />
          );
        }
      `
    }
  ];
  const rnSymbols = collectProjectStringConstants(rnFiles);
  const rnCart = extractAstFlow(rnFiles[1].filePath, rnFiles[1].content, rnSymbols);
  assert.ok(rnCart.routes.some((r) => r.route === "/profile" && r.target === "ProfileScreen"));
  assert.ok(
    rnCart.transitions.some(
      (t) => t.from === "CartScreen" && t.to === "/checkout" && t.trigger === "react-navigation"
    )
  );
  assert.ok(
    rnCart.transitions.some(
      (t) => t.from === "CartScreen" && t.to === "/checkout" && t.trigger === "expo-router"
    )
  );

  // Android Kotlin: Destinations.kt -> AppNav.kt
  const ktFiles = [
    {
      filePath: "app/src/main/java/com/demo/Destinations.kt",
      content: `
        object Destinations {
          const val HOME = "home"
          const val PROFILE = "profile"
        }
      `
    },
    {
      filePath: "app/src/main/java/com/demo/AppNav.kt",
      content: `
        @Composable
        fun HomeScreen(navController: NavController) {
          Text("Welcome")
          navController.navigate(Destinations.PROFILE)
        }
        fun NavGraph() {
          composable(Destinations.HOME) { HomeScreen(navController) }
          composable("orders/{id}") { OrderDetailScreen() }
        }
      `
    }
  ];
  const ktSymbols = collectProjectStringConstants(ktFiles);
  const ktNav = extractAstFlow(ktFiles[1].filePath, ktFiles[1].content, ktSymbols);
  assert.ok(ktNav.routes.some((r) => r.route === "home" && r.target === "HomeScreen"));
  assert.ok(
    ktNav.routes.some((r) => r.route === "orders/{id}" && r.target === "OrderDetailScreen")
  );
  assert.ok(
    ktNav.transitions.some(
      (t) => t.from === "HomeScreen" && t.to === "profile" && t.trigger === "compose.navigate"
    )
  );

  // iOS Swift: AppRoute.swift -> HomeView.swift
  const swiftFiles = [
    {
      filePath: "ios/AppRoute.swift",
      content: `
        enum AppRoute: String {
          case settings = "settings"
          case billing = "billing"
        }
      `
    },
    {
      filePath: "ios/HomeView.swift",
      content: `
        struct HomeView: View {
          var body: some View {
            NavigationLink(value: AppRoute.settings) {
              Text("Settings")
            }
            Button("Upgrade") {}
            .navigationDestination(for: AppRoute.self) { route in
              switch route {
              case .settings: SettingsView()
              case .billing: BillingView()
              }
            }
          }
        }
      `
    }
  ];
  const swiftSymbols = collectProjectStringConstants(swiftFiles);
  const swiftHome = extractAstFlow(swiftFiles[1].filePath, swiftFiles[1].content, swiftSymbols);
  assert.ok(
    swiftHome.transitions.some(
      (t) => t.from === "HomeView" && t.to === "settings" && t.trigger === "swiftui.NavigationLink"
    )
  );
  assert.ok(swiftHome.routes.some((r) => r.route === "settings" && r.target === "SettingsView"));
  assert.ok(swiftHome.routes.some((r) => r.route === "billing" && r.target === "BillingView"));
  assert.ok(swiftHome.visibleTexts.some((v) => v.text === "Upgrade"));
});

test("nested Flutter GoRoute and ShellRoute compose full normalized paths", () => {
  const dartSource = `
    final router = GoRouter(
      routes: [
        ShellRoute(
          builder: (context, state, child) => MainShell(child: child),
          routes: [
            GoRoute(
              path: '/orders',
              name: 'orders',
              builder: (context, state) => const OrdersScreen(),
              routes: [
                GoRoute(
                  path: ':id',
                  name: 'orderDetail',
                  pageBuilder: (context, state) => MaterialPage(
                    child: OrderDetailScreen(),
                  ),
                  routes: [
                    GoRoute(
                      path: 'receipt',
                      builder: (context, state) => ReceiptScreen(),
                    ),
                  ],
                ),
              ],
            ),
          ],
        ),
      ],
    );
  `;

  const ast = extractAstFlow("lib/router.dart", dartSource);
  assert.ok(ast.routes.some((r) => r.route === "(shell)" && r.target === "MainShell"));
  assert.ok(ast.routes.some((r) => r.route === "/orders" && r.target === "OrdersScreen"));
  assert.ok(ast.routes.some((r) => r.route === "/orders/:id" && r.target === "OrderDetailScreen"));
  assert.ok(
    ast.routes.some((r) => r.route === "/orders/:id/receipt" && r.target === "ReceiptScreen")
  );
  // Nested relative segments must never be emitted uncomposed
  assert.equal(
    ast.routes.some((r) => r.route === ":id" || r.route === "receipt"),
    false
  );
});

test("React Navigation v7 static config extracts screens from createNativeStackNavigator and createBottomTabNavigator", () => {
  const tsxSource = `
    export const ROUTES = {
      checkout: "CheckoutFlow"
    } as const;

    const Tabs = createBottomTabNavigator({
      screens: {
        Feed: FeedScreen,
        Profile: {
          screen: ProfileScreen,
          options: { title: "My Profile" }
        }
      }
    });

    const RootStack = createNativeStackNavigator({
      initialRouteName: "Home",
      screens: {
        Home: HomeScreen,
        Settings: {
          screen: SettingsScreen,
          linking: { path: "settings" }
        },
        [ROUTES.checkout]: {
          screen: CheckoutScreen
        }
      }
    });
  `;

  const ast = extractAstFlow("src/navigation.tsx", tsxSource);
  assert.ok(ast.routes.some((r) => r.route === "Feed" && r.target === "FeedScreen"));
  assert.ok(ast.routes.some((r) => r.route === "Profile" && r.target === "ProfileScreen"));
  assert.ok(ast.routes.some((r) => r.route === "Home" && r.target === "HomeScreen"));
  assert.ok(ast.routes.some((r) => r.route === "Settings" && r.target === "SettingsScreen"));
  assert.ok(ast.routes.some((r) => r.route === "CheckoutFlow" && r.target === "CheckoutScreen"));
  assert.ok(ast.visibleTexts.some((v) => v.text === "My Profile"));
});
