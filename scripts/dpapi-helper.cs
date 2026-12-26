using System;
using System.Security.Cryptography;

internal static class DpapiHelper
{
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length != 1 || (args[0] != "protect" && args[0] != "unprotect")) return 2;
            string input = Console.In.ReadToEnd().Trim();
            byte[] data = Convert.FromBase64String(input);
            byte[] result = args[0] == "protect"
                ? ProtectedData.Protect(data, null, DataProtectionScope.CurrentUser)
                : ProtectedData.Unprotect(data, null, DataProtectionScope.CurrentUser);
            Console.Out.Write(Convert.ToBase64String(result));
            return 0;
        }
        catch
        {
            return 1;
        }
    }
}
