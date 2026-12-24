using System;
using System.IO;
using System.Net;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;

namespace JarvisTray
{
    /// <summary>What came back from /api/health.</summary>
    public enum HealthKind
    {
        /// <summary>Nothing answered: refused, timed out, or the port is closed.</summary>
        NoAnswer,
        /// <summary>Something answered, but not with Jarvis Media's health reply.</summary>
        Unexpected,
        /// <summary>Jarvis Media's health reply with ok set.</summary>
        Ok
    }

    /// <summary>The parts of /api/health this app uses. Service values are the server's own words: ok, down, unconfigured.</summary>
    public sealed class HealthReading
    {
        public HealthReading(HealthKind kind, string version, string commit, string plex, string jellyfin, string qbt)
        {
            Kind = kind;
            Version = version;
            Commit = commit;
            Plex = plex;
            Jellyfin = jellyfin;
            Qbt = qbt;
        }

        public HealthKind Kind { get; private set; }
        public string Version { get; private set; }
        public string Commit { get; private set; }
        public string Plex { get; private set; }
        public string Jellyfin { get; private set; }
        public string Qbt { get; private set; }
    }

    /// <summary>Data contract for the parts of the health JSON that are read. Other fields are ignored.</summary>
    [DataContract]
    public sealed class HealthBody
    {
        [DataMember(Name = "ok")]
        public bool Ok { get; set; }

        [DataMember(Name = "version")]
        public string Version { get; set; }

        [DataMember(Name = "commit")]
        public string Commit { get; set; }

        [DataMember(Name = "services")]
        public HealthServices Services { get; set; }
    }

    [DataContract]
    public sealed class HealthServices
    {
        [DataMember(Name = "plex")]
        public string Plex { get; set; }

        [DataMember(Name = "jellyfin")]
        public string Jellyfin { get; set; }

        [DataMember(Name = "qbt")]
        public string Qbt { get; set; }
    }

    /// <summary>Reads /api/health on this PC. Blocking: call it off the UI thread.</summary>
    public static class HealthReader
    {
        public const string HealthPath = "/api/health";

        /// <summary>A cap, so a misbehaving answer cannot fill memory.</summary>
        private const int MaxBodyChars = 64 * 1024;

        /// <summary>Asks the server on 127.0.0.1. The system proxy is never used.</summary>
        public static HealthReading Fetch(int port, int timeoutMs)
        {
            var request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + HealthPath);
            request.Method = "GET";
            request.Accept = "application/json";
            request.UserAgent = "JarvisMedia-Tray";
            request.Proxy = null;
            request.KeepAlive = false;
            request.Timeout = timeoutMs;
            request.ReadWriteTimeout = timeoutMs;
            try
            {
                using (var response = (HttpWebResponse)request.GetResponse())
                {
                    if (response.StatusCode != HttpStatusCode.OK)
                    {
                        return Unexpected();
                    }
                    return Parse(ReadBody(response));
                }
            }
            catch (WebException ex)
            {
                // No response at all: refused or timed out. A response with an error status is an answer.
                if (ex.Response == null) return NoAnswer();
                using (ex.Response)
                {
                    return Unexpected();
                }
            }
            catch (Exception)
            {
                return NoAnswer();
            }
        }

        /// <summary>Reads a health body. Anything that is not Jarvis Media's reply with ok set is Unexpected.</summary>
        public static HealthReading Parse(string body)
        {
            HealthBody parsed;
            try
            {
                var serializer = new DataContractJsonSerializer(typeof(HealthBody));
                using (var stream = new MemoryStream(Encoding.UTF8.GetBytes(body ?? "")))
                {
                    parsed = serializer.ReadObject(stream) as HealthBody;
                }
            }
            catch (Exception)
            {
                return Unexpected();
            }
            if (parsed == null || !parsed.Ok)
            {
                return Unexpected();
            }
            HealthServices services = parsed.Services ?? new HealthServices();
            return new HealthReading(HealthKind.Ok, parsed.Version, parsed.Commit, services.Plex, services.Jellyfin, services.Qbt);
        }

        private static HealthReading NoAnswer()
        {
            return new HealthReading(HealthKind.NoAnswer, null, null, null, null, null);
        }

        private static HealthReading Unexpected()
        {
            return new HealthReading(HealthKind.Unexpected, null, null, null, null, null);
        }

        private static string ReadBody(HttpWebResponse response)
        {
            var text = new StringBuilder();
            using (Stream stream = response.GetResponseStream())
            using (var reader = new StreamReader(stream, Encoding.UTF8))
            {
                var buffer = new char[4096];
                int read;
                while (text.Length < MaxBodyChars && (read = reader.Read(buffer, 0, buffer.Length)) > 0)
                {
                    text.Append(buffer, 0, read);
                }
            }
            return text.ToString();
        }
    }
}
